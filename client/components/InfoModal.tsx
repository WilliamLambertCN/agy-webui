import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  Globe,
  Loader2,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type {
  CliCommandResult,
  UpdateCheckResponse,
  UpdateJobKind,
  UpdateJobStatus,
  UsageSummary,
} from '@shared/protocol';
import { ApiError, api } from '../lib/api';
import { copyText } from '../lib/clipboard';
import { formatMessageTime, formatResetCountdown, quotaBarClass, quotaColorClass } from '../lib/format';
import type { InfoModalTab } from '../hooks/useAgyWebUI';
import { MarkdownContent } from './MarkdownContent';

const MANUAL_WEBUI_UPDATE_CMD = 'git pull --ff-only && npm run build';
const MANUAL_CLI_UPDATE_CMD = 'agy update';
const DISMISSED_JOB_STORAGE_KEY = 'agy_webui_dismissed_update_job_id';
const STALE_FINISHED_JOB_MS = 2 * 60 * 1000;

function readDismissedJobId(): string | null {
  try {
    return window.sessionStorage.getItem(DISMISSED_JOB_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveDismissedJobId(jobId: string | null | undefined): void {
  if (!jobId) return;
  try {
    window.sessionStorage.setItem(DISMISSED_JOB_STORAGE_KEY, jobId);
  } catch {
    // Ignore private-browsing storage failures
  }
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString();
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleDateString();
}

interface InfoModalProps {
  tab: InfoModalTab;
  bootId?: string;
  usage: UsageSummary | null;
  usageLocalReset?: boolean;
  usageNowMs?: number;
  usageLoading: boolean;
  onSelectTab: (tab: InfoModalTab) => void;
  onEnsureUsage: () => void;
  onRefreshUsage: () => void;
  onRefreshStatus?: () => void;
}

const TABS: Array<{ id: Exclude<InfoModalTab, null>; label: string }> = [
  { id: 'usage', label: '额度 / Credits' },
  { id: 'updates', label: '更新' },
  { id: 'config', label: 'Config' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'skills', label: 'Skills' },
  { id: 'agents', label: 'Agents' },
  { id: 'plugin', label: 'Plugins' },
  { id: 'hooks', label: 'Hooks' },
  { id: 'changelog', label: 'Changelog' },
  { id: 'help', label: 'Help' },
];

function isSafeHttpUrl(url: string | undefined | null): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function ReleaseNotesPanel({
  title,
  publishedAt,
  notes,
  defaultOpen,
}: {
  title: string;
  publishedAt?: string | null;
  notes: string;
  defaultOpen: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  const dateLabel = formatShortDate(publishedAt);

  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-slate-600 transition hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/60"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">{title}</span>
          {dateLabel && (
            <span className="shrink-0 text-[11px] font-normal text-slate-400 dark:text-slate-500">
              ({dateLabel})
            </span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-slate-400">
          <span>{expanded ? '收起' : '查看'}</span>
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </span>
      </button>
      {expanded && (
        <div className="agy-md agy-code-scroll max-h-56 overflow-y-auto border-t border-slate-200 px-3 py-2.5 text-xs text-slate-700 dark:border-slate-800 dark:text-slate-300">
          <MarkdownContent text={notes} />
        </div>
      )}
    </div>
  );
}

export function InfoModal({
  tab,
  bootId,
  usage,
  usageLocalReset = false,
  usageNowMs,
  usageLoading,
  onSelectTab,
  onEnsureUsage,
  onRefreshUsage,
  onRefreshStatus,
}: InfoModalProps) {
  const [loading, setLoading] = useState(false);
  const [configData, setConfigData] = useState<{ settingsPath: string; settings: Record<string, unknown> } | null>(null);
  const [cliData, setCliData] = useState<CliCommandResult | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<UpdateJobStatus | null>(null);
  const [cliStarting, setCliStarting] = useState(false);
  const [webuiStarting, setWebuiStarting] = useState(false);
  const [confirmingPending, setConfirmingPending] = useState(false);
  const [cliStartError, setCliStartError] = useState<{ message: string; logs?: string } | null>(null);
  const [webuiStartError, setWebuiStartError] = useState<{ message: string; logs?: string } | null>(null);
  const [restartState, setRestartState] = useState<'idle' | 'waiting' | 'ready' | 'reauth' | 'timeout'>('idle');
  const [restartedVersion, setRestartedVersion] = useState<string | null>(null);
  const [copiedManualCmd, setCopiedManualCmd] = useState<'webui' | 'cli' | null>(null);

  const mountedRef = useRef(true);
  const activeTabRef = useRef<InfoModalTab>(tab);
  const reqIdRef = useRef(0);

  const jobPollTimerRef = useRef<number | null>(null);
  const jobPollAbortRef = useRef<AbortController | null>(null);
  const jobPollTokenRef = useRef(0);

  const restartPollTimerRef = useRef<number | null>(null);
  const restartPollAbortRef = useRef<AbortController | null>(null);
  const restartPollTokenRef = useRef(0);

  const usageStateRef = useRef({ usage, usageLoading, onEnsureUsage });
  useEffect(() => {
    usageStateRef.current = { usage, usageLoading, onEnsureUsage };
  }, [usage, usageLoading, onEnsureUsage]);

  const onRefreshStatusRef = useRef(onRefreshStatus);
  useEffect(() => {
    onRefreshStatusRef.current = onRefreshStatus;
  }, [onRefreshStatus]);

  const bootIdRef = useRef(bootId);
  useEffect(() => {
    bootIdRef.current = bootId;
  }, [bootId]);

  useEffect(() => {
    activeTabRef.current = tab;
  }, [tab]);

  const stopJobPoll = useCallback(() => {
    jobPollTokenRef.current += 1;
    if (jobPollTimerRef.current !== null) {
      window.clearTimeout(jobPollTimerRef.current);
      jobPollTimerRef.current = null;
    }
    if (jobPollAbortRef.current) {
      jobPollAbortRef.current.abort();
      jobPollAbortRef.current = null;
    }
  }, []);

  const stopRestartPoll = useCallback(() => {
    restartPollTokenRef.current += 1;
    if (restartPollTimerRef.current !== null) {
      window.clearTimeout(restartPollTimerRef.current);
      restartPollTimerRef.current = null;
    }
    if (restartPollAbortRef.current) {
      restartPollAbortRef.current.abort();
      restartPollAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopJobPoll();
      stopRestartPoll();
    };
  }, [stopJobPoll, stopRestartPoll]);

  const loadTabData = useCallback((targetTab: Exclude<InfoModalTab, null | 'usage'>, forceRefresh = false) => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError(null);
    if (!forceRefresh && targetTab !== 'updates') setCliData(null);

    if (targetTab === 'updates') {
      void api
        .checkUpdates(forceRefresh)
        .then((res) => {
          if (mountedRef.current && reqIdRef.current === reqId) setUpdateInfo(res);
        })
        .catch((err) => {
          if (mountedRef.current && reqIdRef.current === reqId) {
            setError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (mountedRef.current && reqIdRef.current === reqId) setLoading(false);
        });
      return;
    }

    if (targetTab === 'config') {
      void api
        .getConfig()
        .then((res) => {
          if (mountedRef.current && reqIdRef.current === reqId) setConfigData(res);
        })
        .catch((err) => {
          if (mountedRef.current && reqIdRef.current === reqId) {
            setError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (mountedRef.current && reqIdRef.current === reqId) setLoading(false);
        });
      return;
    }

    void api
      .runCliCommand(targetTab, forceRefresh)
      .then((res) => {
        if (mountedRef.current && reqIdRef.current === reqId) setCliData(res);
      })
      .catch((err) => {
        if (mountedRef.current && reqIdRef.current === reqId) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (mountedRef.current && reqIdRef.current === reqId) setLoading(false);
      });
  }, []);

  const startWaitingForRestart = useCallback(
    (prevBootId?: string, initialDelayMs = 1800) => {
      stopJobPoll();
      stopRestartPoll();
      setRestartState('waiting');
      setRestartedVersion(null);
      const token = restartPollTokenRef.current;
      const deadline = Date.now() + 60_000;

      const scheduleNext = (delayMs: number) => {
        if (!mountedRef.current || restartPollTokenRef.current !== token) return;
        restartPollTimerRef.current = window.setTimeout(poll, delayMs);
      };

      const poll = () => {
        if (!mountedRef.current || restartPollTokenRef.current !== token) return;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          setRestartState('timeout');
          return;
        }
        const controller = new AbortController();
        restartPollAbortRef.current = controller;
        let timedOut = false;
        const reqTimer = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, Math.min(8_000, remainingMs));

        void api
          .getStatus(controller.signal)
          .then((st) => {
            window.clearTimeout(reqTimer);
            if (!mountedRef.current || restartPollTokenRef.current !== token) return;
            // Only declare ready when the restarted process reports a brand-new bootId
            if (prevBootId && st.bootId === prevBootId) {
              scheduleNext(1200);
              return;
            }
            setRestartedVersion(st.webuiVersion || null);
            setRestartState('ready');
            onRefreshStatusRef.current?.();
          })
          .catch((err) => {
            window.clearTimeout(reqTimer);
            if (!mountedRef.current || restartPollTokenRef.current !== token) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
              if (!timedOut) return;
              if (Date.now() >= deadline) {
                setRestartState('timeout');
                return;
              }
              scheduleNext(1200);
              return;
            }
            // If old session cookie was invalidated by restart (e.g. previous logout bumped sessionEpoch),
            // probe /api/auth/me so we prompt immediate reload/login instead of hanging 60s.
            if (err instanceof ApiError && err.status === 401) {
              const authRemainMs = deadline - Date.now();
              if (authRemainMs <= 0) {
                setRestartState('timeout');
                return;
              }
              const authController = new AbortController();
              restartPollAbortRef.current = authController;
              let authTimedOut = false;
              const authTimer = window.setTimeout(() => {
                authTimedOut = true;
                authController.abort();
              }, Math.min(5_000, authRemainMs));
              void api
                .checkAuth(authController.signal)
                .then((authRes) => {
                  window.clearTimeout(authTimer);
                  if (!mountedRef.current || restartPollTokenRef.current !== token) return;
                  if (!authRes.authenticated) {
                    setRestartState('reauth');
                    return;
                  }
                  scheduleNext(1500);
                })
                .catch((authErr) => {
                  window.clearTimeout(authTimer);
                  if (!mountedRef.current || restartPollTokenRef.current !== token) return;
                  if (authErr instanceof DOMException && authErr.name === 'AbortError' && !authTimedOut) return;
                  if (Date.now() >= deadline) {
                    setRestartState('timeout');
                    return;
                  }
                  scheduleNext(1500);
                });
              return;
            }
            if (Date.now() >= deadline) {
              setRestartState('timeout');
              return;
            }
            scheduleNext(1500);
          });
      };

      scheduleNext(initialDelayMs);
    },
    [stopJobPoll, stopRestartPoll]
  );

  const startJobPoll = useCallback(
    (kind: UpdateJobKind, prevBootId?: string) => {
      stopJobPoll();
      const token = jobPollTokenRef.current;
      let transientErrors = 0;

      const scheduleNext = (delayMs: number) => {
        if (!mountedRef.current || jobPollTokenRef.current !== token) return;
        jobPollTimerRef.current = window.setTimeout(poll, delayMs);
      };

      const poll = () => {
        if (!mountedRef.current || jobPollTokenRef.current !== token) return;
        const controller = new AbortController();
        jobPollAbortRef.current = controller;
        let timedOut = false;
        const reqTimer = window.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 8_000);

        void api
          .getUpdateStatus(controller.signal)
          .then((job) => {
            window.clearTimeout(reqTimer);
            if (!mountedRef.current || jobPollTokenRef.current !== token) return;
            transientErrors = 0;

            // Server already restarted into a new process between two polls
            if (kind === 'webui' && prevBootId && job.bootId && job.bootId !== prevBootId) {
              startWaitingForRestart(prevBootId, 0);
              return;
            }

            setActiveJob(job);

            if (job.state === 'running') {
              scheduleNext(1000);
              return;
            }
            if (job.state === 'restarting') {
              startWaitingForRestart(job.bootId || prevBootId, 1600);
              return;
            }

            stopJobPoll();
            onRefreshStatusRef.current?.();
            if (activeTabRef.current === 'updates') {
              loadTabData('updates', true);
            }
          })
          .catch((err) => {
            window.clearTimeout(reqTimer);
            if (!mountedRef.current || jobPollTokenRef.current !== token) return;
            if (err instanceof DOMException && err.name === 'AbortError' && !timedOut) return;

            if (err instanceof ApiError && err.status === 401 && kind === 'webui') {
              stopJobPoll();
              const authController = new AbortController();
              jobPollAbortRef.current = authController;
              let authTimedOut = false;
              const authTimer = window.setTimeout(() => {
                authTimedOut = true;
                authController.abort();
              }, 5_000);
              void api
                .checkAuth(authController.signal)
                .then((authRes) => {
                  window.clearTimeout(authTimer);
                  if (!mountedRef.current) return;
                  if (!authRes.authenticated) {
                    setRestartState('reauth');
                  } else {
                    startWaitingForRestart(prevBootId, 800);
                  }
                })
                .catch((authErr) => {
                  window.clearTimeout(authTimer);
                  if (!mountedRef.current) return;
                  if (authErr instanceof DOMException && authErr.name === 'AbortError' && !authTimedOut) return;
                  startWaitingForRestart(prevBootId, 1000);
                });
              return;
            }

            transientErrors += 1;
            // During a WebUI update, consecutive 502/network/timeout drops likely mean the old process has exited for restart
            if (kind === 'webui' && transientErrors >= 2) {
              startWaitingForRestart(prevBootId, 1000);
              return;
            }

            if (transientErrors <= 4) {
              scheduleNext(1200);
              return;
            }

            stopJobPoll();
            setActiveJob(null);
            const message = timedOut
              ? '查询更新进度多次超时（代理或网络可能中断），请稍后点击「重新检查」确认结果'
              : `查询更新进度失败：${err instanceof Error ? err.message : String(err)}`;
            if (kind === 'cli') {
              setCliStartError({ message });
            } else {
              setWebuiStartError({ message });
            }
          });
      };

      scheduleNext(800);
    },
    [loadTabData, startWaitingForRestart, stopJobPoll]
  );

  const restartTerminal = restartState === 'ready' || restartState === 'reauth' || restartState === 'timeout';
  const cliUpdating = cliStarting || (activeJob?.kind === 'cli' && activeJob.state === 'running');
  const webuiUpdating =
    webuiStarting ||
    (!restartTerminal &&
      activeJob?.kind === 'webui' &&
      (activeJob.state === 'running' || activeJob.state === 'restarting'));
  const anyUpdating = cliUpdating || webuiUpdating;
  const dismissLocked = anyUpdating || restartState === 'waiting';

  const handleUpdateCli = useCallback(async () => {
    if (anyUpdating) return;
    setCliStarting(true);
    setCliStartError(null);
    try {
      const res = await api.updateCli();
      if (!mountedRef.current) return;
      setActiveJob(res.job);
      if (res.job.state === 'running') {
        startJobPoll('cli', res.job.bootId || bootIdRef.current);
      } else {
        onRefreshStatusRef.current?.();
        if (activeTabRef.current === 'updates') loadTabData('updates', true);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setCliStartError({
        message: err instanceof Error ? err.message : String(err),
        logs: err instanceof ApiError ? err.logs : undefined,
      });
    } finally {
      if (mountedRef.current) setCliStarting(false);
    }
  }, [anyUpdating, loadTabData, startJobPoll]);

  const handleUpdateWebui = useCallback(async () => {
    if (anyUpdating) return;
    setWebuiStarting(true);
    setWebuiStartError(null);
    setRestartState('idle');
    try {
      const res = await api.updateWebui();
      if (!mountedRef.current) return;
      setActiveJob(res.job);
      const refBootId = res.job.bootId || bootIdRef.current;
      if (res.job.state === 'running') {
        startJobPoll('webui', refBootId);
      } else if (res.job.state === 'restarting') {
        startWaitingForRestart(refBootId, 1600);
      } else {
        onRefreshStatusRef.current?.();
        if (activeTabRef.current === 'updates') loadTabData('updates', true);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setWebuiStartError({
        message: err instanceof Error ? err.message : String(err),
        logs: err instanceof ApiError ? err.logs : undefined,
      });
    } finally {
      if (mountedRef.current) setWebuiStarting(false);
    }
  }, [anyUpdating, loadTabData, startJobPoll, startWaitingForRestart]);

  const handleConfirmPendingCleanup = useCallback(async () => {
    if (confirmingPending || anyUpdating) return;
    const marker = updateInfo?.webui.pendingMarker;
    setConfirmingPending(true);
    setWebuiStartError(null);
    try {
      await api.confirmPendingWebuiCleanup({
        jobId: marker?.jobId || undefined,
        backupDirName: marker?.backupDirName || undefined,
      });
      if (!mountedRef.current) return;
      onRefreshStatusRef.current?.();
      loadTabData('updates', true);
    } catch (err) {
      if (!mountedRef.current) return;
      setWebuiStartError({
        message: err instanceof Error ? err.message : String(err),
        logs: err instanceof ApiError ? err.logs : undefined,
      });
    } finally {
      if (mountedRef.current) setConfirmingPending(false);
    }
  }, [anyUpdating, confirmingPending, loadTabData, updateInfo?.webui.pendingMarker]);

  const handleCopyManualCmd = (target: 'webui' | 'cli') => {
    const cmd = target === 'webui' ? MANUAL_WEBUI_UPDATE_CMD : MANUAL_CLI_UPDATE_CMD;
    void copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedManualCmd(target);
      window.setTimeout(() => setCopiedManualCmd((curr) => (curr === target ? null : curr)), 1500);
    });
  };

  const dismissFinishedJob = () => {
    if (activeJob?.jobId) saveDismissedJobId(activeJob.jobId);
    setActiveJob(null);
    setCliStartError(null);
    setWebuiStartError(null);
  };

  const handleRecheckUpdates = () => {
    if (!anyUpdating && restartState !== 'waiting') {
      if (restartTerminal) {
        setRestartState('idle');
      }
      if (activeJob?.jobId && (activeJob.state === 'succeeded' || activeJob.state === 'failed')) {
        saveDismissedJobId(activeJob.jobId);
        setActiveJob(null);
      } else if (restartTerminal && activeJob?.state === 'restarting') {
        setActiveJob(null);
      }
      setCliStartError(null);
      setWebuiStartError(null);

      // Re-attach live polling if a background job is still active on the server after network recovery (R14-03)
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 8_000);
      void api
        .getUpdateStatus(controller.signal)
        .then((job) => {
          window.clearTimeout(timer);
          if (!mountedRef.current || !job.kind || job.state === 'idle') return;
          if (job.state === 'running') {
            setActiveJob(job);
            startJobPoll(job.kind, job.bootId || bootIdRef.current);
          } else if (job.state === 'restarting' && job.kind === 'webui') {
            setActiveJob(job);
            startWaitingForRestart(job.bootId || bootIdRef.current, 800);
          } else if (
            (job.state === 'succeeded' || job.state === 'failed') &&
            job.jobId &&
            readDismissedJobId() !== job.jobId
          ) {
            setActiveJob(job);
          }
        })
        .catch(() => {
          window.clearTimeout(timer);
        });
    }
    loadTabData('updates', true);
  };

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

  // Hydrate / resume any server-side update job once whenever entering the `updates` tab
  useEffect(() => {
    if (tab !== 'updates') return;
    let cancelled = false;
    void api
      .getUpdateStatus()
      .then((job) => {
        if (cancelled || !mountedRef.current) return;
        if (!job.kind || job.state === 'idle') return;
        if (job.state === 'running') {
          setActiveJob(job);
          startJobPoll(job.kind, job.bootId || bootIdRef.current);
          return;
        }
        if (job.state === 'restarting') {
          setActiveJob(job);
          startWaitingForRestart(job.bootId || bootIdRef.current, 1200);
          return;
        }
        // Only auto-show recently finished (<2 min) jobs that the user hasn't dismissed
        const dismissedId = readDismissedJobId();
        const finishedTs = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
        const isRecent = Number.isFinite(finishedTs) && Date.now() - finishedTs < STALE_FINISHED_JOB_MS;
        if (isRecent && (!job.jobId || job.jobId !== dismissedId)) {
          setActiveJob(job);
        }
      })
      .catch(() => {
        // Ignore non-fatal status sync failure on initial open
      });
    return () => {
      cancelled = true;
    };
  }, [tab, startJobPoll, startWaitingForRestart]);

  useEffect(() => {
    if (!tab) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !dismissLocked) onSelectTab(null);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [tab, dismissLocked, onSelectTab]);

  if (!tab) return null;

  const webuiJob = activeJob?.kind === 'webui' ? activeJob : null;
  const cliJob = activeJob?.kind === 'cli' ? activeJob : null;
  const safeReleaseUrl = isSafeHttpUrl(updateInfo?.webui.releaseUrl) ? updateInfo.webui.releaseUrl : null;
  const safeCliReleaseUrl = isSafeHttpUrl(updateInfo?.cli.releaseUrl) ? updateInfo.cli.releaseUrl : null;
  const isDiverged =
    Boolean(updateInfo) &&
    !updateInfo!.webui.error &&
    updateInfo!.webui.behindCount > 0 &&
    updateInfo!.webui.aheadCount > 0;

  return (
    <div className="agy-fade-in fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6">
      <div
        className="fixed inset-0 bg-slate-950/65 backdrop-blur-xs"
        onClick={() => {
          if (!dismissLocked) onSelectTab(null);
        }}
      />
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
            {tab !== 'usage' && tab !== 'updates' && (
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
              title={dismissLocked ? '关闭弹窗（更新任务将在后台继续，重开弹窗可恢复查看进度）' : '关闭弹窗'}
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
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  {usage ? (
                    usageLocalReset && typeof usageNowMs === 'number' ? (
                      <>
                        <span>
                          更新于：{formatMessageTime(new Date(usageNowMs).toISOString(), usageNowMs)}
                        </span>
                        {usage.fetchedAt && (
                          <span className="ml-1.5 text-[11px] opacity-70">
                            （已按刷新时间推算，原缓存 {formatMessageTime(usage.fetchedAt, usageNowMs)}）
                          </span>
                        )}
                      </>
                    ) : (
                      <span>更新于：{formatMessageTime(usage.fetchedAt, usageNowMs) || '--'}</span>
                    )
                  ) : (
                    <span>更新于：--</span>
                  )}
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
                          {formatResetCountdown(b.resetTime, usageNowMs)}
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
              {usage?.creditsError && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                  AI Credits 查询失败（15 秒后可自动重试）：{usage.creditsError}
                </div>
              )}
            </div>
          ) : tab === 'updates' ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    检查于：{updateInfo?.checkedAt ? new Date(updateInfo.checkedAt).toLocaleTimeString() : '--'}
                  </span>
                  {updateInfo?.fromCache && (
                    <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      缓存
                    </span>
                  )}
                  {typeof updateInfo?.cacheTtlSec === 'number' && updateInfo.cacheTtlSec > 0 && (
                    <span className="text-[11px] text-slate-400 dark:text-slate-500">
                      · 有效期{' '}
                      {updateInfo.cacheTtlSec % 3600 === 0
                        ? `${updateInfo.cacheTtlSec / 3600} 小时`
                        : updateInfo.cacheTtlSec % 60 === 0
                          ? `${updateInfo.cacheTtlSec / 60} 分钟`
                          : `${updateInfo.cacheTtlSec} 秒`}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  disabled={loading || anyUpdating}
                  onClick={handleRecheckUpdates}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  title="跳过缓存，立即从 GitHub Releases 与 Git 远端重新检查"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                  重新检查
                </button>
              </div>

              {error && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-500 dark:text-rose-300">
                  {error}
                </div>
              )}

              {updateInfo?.busy && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>当前有正在运行的会话或待处理审批弹窗，请待执行完成或中断后再触发更新。</span>
                </div>
              )}

              {loading && !updateInfo ? (
                <div className="flex items-center justify-center py-12 text-xs text-slate-400">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin text-indigo-500" />
                  正在检查 WebUI 与 CLI 版本状态...
                </div>
              ) : updateInfo ? (
                <>
                  {/* AGY WebUI Card */}
                  <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/60">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Globe className="h-4 w-4 text-indigo-500" />
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            AGY WebUI
                          </span>
                          <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-indigo-600 dark:text-indigo-300">
                            v{updateInfo.webui.currentVersion}
                          </span>
                          {updateInfo.webui.branch && (
                            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              <GitBranch className="h-3 w-3" />
                              {updateInfo.webui.branch}
                              {updateInfo.webui.currentCommit ? `@${updateInfo.webui.currentCommit}` : ''}
                            </span>
                          )}
                        </div>
                        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                          {updateInfo.webui.error ? (
                            <span className="text-amber-600 dark:text-amber-300">{updateInfo.webui.error}</span>
                          ) : updateInfo.webui.hasUpdate ? (
                            <span className="font-medium text-indigo-600 dark:text-indigo-300">
                              发现远端更新：落后 {updateInfo.webui.behindCount} 个提交
                              {updateInfo.webui.latestVersion ? `（远端 v${updateInfo.webui.latestVersion}）` : ''}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              已是最新版本
                              {updateInfo.webui.aheadCount > 0 ? `（本地领先 ${updateInfo.webui.aheadCount} 个未推送提交）` : ''}
                            </span>
                          )}
                        </div>
                      </div>
                      {safeReleaseUrl && (
                        <a
                          href={safeReleaseUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:border-indigo-400/60 hover:text-indigo-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:text-indigo-300"
                        >
                          <span>GitHub Releases</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>

                    {updateInfo.webui.pendingWarning && (
                      <div className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs break-words text-amber-700 dark:text-amber-300">
                        <div>{updateInfo.webui.pendingWarning}</div>
                        {updateInfo.webui.pendingMarker?.canConfirmCleanup && updateInfo.webui.selfUpdateEnabled && (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={confirmingPending || anyUpdating}
                              onClick={() => void handleConfirmPendingCleanup()}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-amber-500 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {confirmingPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                              <span>确认当前新版运行正常并清理旧备份</span>
                            </button>
                            {updateInfo.webui.pendingMarker.backupDirName && (
                              <span className="font-mono text-[11px] opacity-85">
                                {updateInfo.webui.pendingMarker.backupDirName}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {!updateInfo.webui.workingTreeClean && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                        <div className="font-medium">检测到本地源码存在未提交改动，已锁定自动更新：</div>
                        <div className="mt-1 font-mono text-[11px] break-all">
                          {updateInfo.webui.dirtyFiles.join(', ')}
                          {(updateInfo.webui.dirtyTruncatedCount ?? 0) > 0
                            ? ` 等共 ${updateInfo.webui.dirtyFiles.length + (updateInfo.webui.dirtyTruncatedCount ?? 0)} 个文件`
                            : ''}
                        </div>
                      </div>
                    )}

                    {isDiverged && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                        当前分支与远端已分叉（落后 {updateInfo.webui.behindCount} 个提交、本地领先{' '}
                        {updateInfo.webui.aheadCount} 个未推送提交），无法自动快进（--ff-only），请在终端手动合并或
                        rebase 后再更新。
                      </div>
                    )}

                    {updateInfo.webui.commits.length > 0 && (
                      <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-800 dark:bg-slate-900">
                        <div className="mb-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          待拉取更新内容（最新 {updateInfo.webui.commits.length} 条）
                        </div>
                        <ul className="space-y-1 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                          {updateInfo.webui.commits.map((c) => (
                            <li key={c.hash} className="flex gap-2">
                              <span className="shrink-0 text-indigo-500 dark:text-indigo-400">{c.hash}</span>
                              <span className="min-w-0 break-words">{c.subject}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {updateInfo.webui.releaseNotes && (
                      <ReleaseNotesPanel
                        key={`webui-${updateInfo.webui.releaseVersion || updateInfo.webui.currentVersion}-${String(updateInfo.webui.hasUpdate)}`}
                        title={`v${updateInfo.webui.releaseVersion || updateInfo.webui.latestVersion || updateInfo.webui.currentVersion} 更新日志（Release Note）`}
                        publishedAt={updateInfo.webui.publishedAt}
                        notes={updateInfo.webui.releaseNotes}
                        defaultOpen={updateInfo.webui.hasUpdate}
                      />
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={
                          anyUpdating ||
                          restartState === 'waiting' ||
                          updateInfo.busy ||
                          !updateInfo.webui.selfUpdateEnabled ||
                          !updateInfo.webui.canFastForward
                        }
                        onClick={() => void handleUpdateWebui()}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45"
                        title={
                          !updateInfo.webui.selfUpdateEnabled
                            ? '需在 .env 配置 ENABLE_SELF_UPDATE=true 启用'
                            : updateInfo.webui.pendingWarning
                              ? updateInfo.webui.pendingWarning
                              : !updateInfo.webui.hasUpdate
                                ? '当前已是最新版本'
                                : !updateInfo.webui.workingTreeClean
                                  ? '本地源码有未提交修改'
                                  : updateInfo.webui.aheadCount > 0
                                    ? '本地存在未推送提交，无法快进更新'
                                    : '拉取代码、构建并重启服务'
                        }
                      >
                        {webuiUpdating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <ArrowUpCircle className="h-3.5 w-3.5" />
                        )}
                        <span>{webuiUpdating ? '正在拉取并构建...' : '一键更新 WebUI'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleCopyManualCmd('webui')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        title={MANUAL_WEBUI_UPDATE_CMD}
                      >
                        {copiedManualCmd === 'webui' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>{copiedManualCmd === 'webui' ? '已复制命令' : '复制手动更新命令'}</span>
                      </button>

                      <span className="text-[11px] text-slate-400 dark:text-slate-500">
                        {updateInfo.webui.selfUpdateEnabled
                          ? `自更新已启用（重启模式：${updateInfo.webui.restartMode}）`
                          : '在线自更新默认关闭，可在 .env 设置 ENABLE_SELF_UPDATE=true 开启'}
                      </span>
                    </div>

                    {webuiJob?.state === 'running' && (
                      <div className="flex items-center gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-2.5 text-xs text-indigo-700 dark:text-indigo-300">
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                        <span>{webuiJob.phase || '正在后台执行 WebUI 更新...'}</span>
                      </div>
                    )}

                    {restartState === 'waiting' && (
                      <div className="flex items-center gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 p-2.5 text-xs text-indigo-700 dark:text-indigo-300">
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                        <span>构建成功，服务正在重启，正在等待新进程恢复...</span>
                      </div>
                    )}

                    {restartState === 'ready' && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                          服务已重启就绪{restartedVersion ? `（v${restartedVersion}）` : ''}，请刷新页面加载新版前端。
                        </span>
                        <button
                          type="button"
                          onClick={() => window.location.reload()}
                          className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                        >
                          立即刷新页面
                        </button>
                      </div>
                    )}

                    {restartState === 'reauth' && (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <AlertTriangle className="h-4 w-4 shrink-0" />
                          服务已重启就绪，当前登录会话已过期，请刷新页面并重新登录。
                        </span>
                        <button
                          type="button"
                          onClick={() => window.location.reload()}
                          className="rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-500"
                        >
                          立即刷新页面
                        </button>
                      </div>
                    )}

                    {restartState === 'timeout' && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                        等待新服务恢复超时。如未使用无条件重启守护进程，请在本机手动重新启动 agy-webui，然后刷新页面。
                      </div>
                    )}

                    {webuiStartError && (
                      <div className="space-y-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-600 dark:text-rose-300">
                        <div className="font-medium break-words">{webuiStartError.message}</div>
                        {webuiStartError.logs && (
                          <pre className="max-h-40 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-200">
                            {webuiStartError.logs}
                          </pre>
                        )}
                      </div>
                    )}

                    {webuiJob?.state === 'failed' && webuiJob.error && (
                      <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs font-medium break-words text-rose-600 dark:text-rose-300">
                        <span className="min-w-0">
                          {webuiJob.error}
                          {webuiJob.finishedAt ? `（${formatShortTime(webuiJob.finishedAt)}）` : ''}
                        </span>
                        <button
                          type="button"
                          onClick={dismissFinishedJob}
                          className="shrink-0 rounded p-0.5 text-rose-500/80 hover:bg-rose-500/15"
                          aria-label="关闭结果提示"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {webuiJob?.state === 'succeeded' && !webuiJob.restarting && restartState === 'idle' && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        <span className="inline-flex items-center gap-1.5">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                          <span>
                            {webuiJob.updated
                              ? `WebUI 已更新至 v${webuiJob.toVersion || updateInfo.webui.currentVersion}`
                              : '当前 WebUI 已是最新版本'}
                            {webuiJob.finishedAt ? ` · ${formatShortTime(webuiJob.finishedAt)}` : ''}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={dismissFinishedJob}
                          className="shrink-0 rounded p-0.5 text-emerald-600/80 hover:bg-emerald-500/15 dark:text-emerald-300/80"
                          aria-label="关闭结果提示"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {webuiJob?.output && (
                      <pre className="max-h-44 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-slate-200">
                        {webuiJob.output}
                      </pre>
                    )}
                  </div>

                  {/* Antigravity CLI Card */}
                  <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/60">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Terminal className="h-4 w-4 text-sky-500" />
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Antigravity CLI (agy)
                          </span>
                          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[11px] font-medium text-sky-600 dark:text-sky-300">
                            v{updateInfo.cli.currentVersion}
                          </span>
                        </div>
                        <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                          {updateInfo.cli.error ? (
                            <span className="text-amber-600 dark:text-amber-300">{updateInfo.cli.error}</span>
                          ) : updateInfo.cli.hasUpdate ? (
                            <span className="font-medium text-sky-600 dark:text-sky-300">
                              发现远端更新：v{updateInfo.cli.latestVersion}
                              {updateInfo.cli.publishedAt ? `（发布于 ${formatShortDate(updateInfo.cli.publishedAt)}）` : ''}
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              已是最新版本
                            </span>
                          )}
                        </div>
                      </div>
                      {safeCliReleaseUrl && (
                        <a
                          href={safeCliReleaseUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:border-sky-400/60 hover:text-sky-600 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:text-sky-300"
                        >
                          <span>GitHub Releases</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>

                    {updateInfo.cli.releaseNotes && (
                      <ReleaseNotesPanel
                        key={`cli-${updateInfo.cli.latestVersion || updateInfo.cli.currentVersion}-${String(updateInfo.cli.hasUpdate)}`}
                        title={`v${updateInfo.cli.latestVersion || updateInfo.cli.currentVersion} 更新日志（Release Note）`}
                        publishedAt={updateInfo.cli.publishedAt}
                        notes={updateInfo.cli.releaseNotes}
                        defaultOpen={updateInfo.cli.hasUpdate}
                      />
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={
                          anyUpdating ||
                          restartState === 'waiting' ||
                          updateInfo.busy ||
                          !updateInfo.cli.hasUpdate
                        }
                        onClick={() => void handleUpdateCli()}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-45"
                        title={
                          updateInfo.cli.error
                            ? '远端版本检查失败，请先重新检查或手动更新'
                            : !updateInfo.cli.hasUpdate
                              ? '当前已是最新版本'
                              : '执行官方 agy update（更新期间会短暂重启 agy acp 释放文件锁）'
                        }
                      >
                        {cliUpdating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <ArrowUpCircle className="h-3.5 w-3.5" />
                        )}
                        <span>{cliUpdating ? '正在执行 agy update...' : '一键更新 CLI'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleCopyManualCmd('cli')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
                        title={MANUAL_CLI_UPDATE_CMD}
                      >
                        {copiedManualCmd === 'cli' ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>{copiedManualCmd === 'cli' ? '已复制命令' : '复制手动更新命令'}</span>
                      </button>

                      <span className="text-[11px] text-slate-400 dark:text-slate-500">
                        检测到官方新版本后才允许触发 agy update（更新期间会短暂重启 agy acp）
                      </span>
                    </div>

                    {cliJob?.state === 'running' && (
                      <div className="flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-xs text-sky-700 dark:text-sky-300">
                        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                        <span>{cliJob.phase || '正在执行 agy update...'}</span>
                      </div>
                    )}

                    {cliStartError && (
                      <div className="space-y-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-600 dark:text-rose-300">
                        <div className="font-medium break-words">{cliStartError.message}</div>
                        {cliStartError.logs && (
                          <pre className="max-h-40 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] whitespace-pre-wrap text-slate-200">
                            {cliStartError.logs}
                          </pre>
                        )}
                      </div>
                    )}

                    {cliJob?.state === 'failed' && cliJob.error && (
                      <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs font-medium break-words text-rose-600 dark:text-rose-300">
                        <span className="min-w-0">
                          {cliJob.error}
                          {cliJob.finishedAt ? `（${formatShortTime(cliJob.finishedAt)}）` : ''}
                        </span>
                        <button
                          type="button"
                          onClick={dismissFinishedJob}
                          className="shrink-0 rounded p-0.5 text-rose-500/80 hover:bg-rose-500/15"
                          aria-label="关闭结果提示"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {cliJob?.warning && (
                      <div className="flex items-start justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                        <span className="flex min-w-0 items-start gap-2">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                          <span className="break-words">
                            {cliJob.warning}
                            {cliJob.finishedAt ? `（${formatShortTime(cliJob.finishedAt)}）` : ''}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={dismissFinishedJob}
                          className="shrink-0 rounded p-0.5 text-amber-600/80 hover:bg-amber-500/15 dark:text-amber-300/80"
                          aria-label="关闭结果提示"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {cliJob?.state === 'succeeded' && !cliJob.warning && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        <span className="inline-flex items-center gap-1.5">
                          <CheckCircle2 className="h-4 w-4 shrink-0" />
                          <span>
                            {cliJob.updated
                              ? `CLI 已从 v${cliJob.fromVersion || 'unknown'} 更新并生效至 v${cliJob.toVersion || 'unknown'}`
                              : `CLI 当前已是最新版本（v${cliJob.toVersion || updateInfo.cli.currentVersion}）`}
                            {cliJob.finishedAt ? ` · ${formatShortTime(cliJob.finishedAt)}` : ''}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={dismissFinishedJob}
                          className="shrink-0 rounded p-0.5 text-emerald-600/80 hover:bg-emerald-500/15 dark:text-emerald-300/80"
                          aria-label="关闭结果提示"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}

                    {cliJob?.output && (
                      <pre className="max-h-44 overflow-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] whitespace-pre-wrap text-slate-200">
                        {cliJob.output}
                      </pre>
                    )}
                  </div>
                </>
              ) : null}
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
