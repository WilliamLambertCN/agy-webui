import type { QuotaBucket, TurnRequestMetrics, UsageSummary } from '@shared/protocol';

export function formatRequestMetricsSummary(metrics: TurnRequestMetrics): string {
  const ttft = typeof metrics.ttftMs === 'number' ? `${(metrics.ttftMs / 1000).toFixed(2)} s` : '—';
  const tps = typeof metrics.tps === 'number' ? `${metrics.tps.toFixed(1)} tok/s` : '—';
  const cache = typeof metrics.cacheHitRate === 'number' ? `${(metrics.cacheHitRate * 100).toFixed(2)}%` : '—';
  return `TTFT ${ttft} · 平均 TPS ${tps} · 缓存命中 ${cache}`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

export function formatRelativeTime(iso: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatFullLocalTime(iso: string | undefined): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatMessageTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date(nowMs);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return hms;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}

export function formatDuration(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '<1s';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m ${pad2(sec)}s`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}h ${pad2(min)}m ${pad2(sec)}s`;
}

export function formatLiveDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return '0s';
  return formatDuration(ms);
}

export function formatResetCountdown(resetIso: string | undefined, nowMs = Date.now()): string {
  if (!resetIso || resetIso.startsWith('1970-')) return '未消耗';
  const target = Date.parse(resetIso);
  if (!Number.isFinite(target)) return '';
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  if (diffSec === 0) return '即将刷新';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h 后刷新`;
  if (hours > 0) return `${hours}h ${mins}m 后刷新`;
  return `${Math.max(1, mins)}m 后刷新`;
}

export interface DisplayUsageState {
  usage: UsageSummary | null;
  /** True when at least one 5H/7D bucket crossed its resetTime and was locally restored to 100% for display. */
  hasLocalReset: boolean;
  /** Earliest future bucket reset timestamp in epoch ms (null if none), for zero-polling boundary updates. */
  nextResetAtMs: number | null;
}

const MAX_BROWSER_TIMEOUT_MS = 2_147_483_647;

/**
 * Computes the one-shot setTimeout delay (ms) to wake up right after an absolute `nextResetAtMs` timestamp.
 * Using an absolute deadline instead of a render-time relative delay guarantees delayed snapshots never
 * accumulate elapsed wait time onto the scheduled timer (R30-01).
 */
export function computeNextQuotaTimerDelayMs(
  nextResetAtMs: number | null,
  nowMs = Date.now(),
  bufferMs = 250
): number | null {
  if (nextResetAtMs === null || !Number.isFinite(nextResetAtMs)) return null;
  const remainingMs = nextResetAtMs - nowMs;
  if (remainingMs <= 0) return 0;
  return Math.min(remainingMs + bufferMs, MAX_BROWSER_TIMEOUT_MS);
}

function resolveQuotaBucketForDisplay(
  bucket: QuotaBucket | undefined,
  nowMs: number,
  tracker: { hasLocalReset: boolean; earliestResetAtMs: number | null }
): QuotaBucket | undefined {
  if (!bucket) return undefined;
  if (!bucket.resetTime || bucket.resetTime.startsWith('1970-')) return bucket;
  const resetMs = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetMs)) return bucket;
  if (nowMs >= resetMs) {
    tracker.hasLocalReset = true;
    return {
      ...bucket,
      remainingFraction: 1,
      remainingPercent: 100,
      resetTime: '',
    };
  }
  if (tracker.earliestResetAtMs === null || resetMs < tracker.earliestResetAtMs) {
    tracker.earliestResetAtMs = resetMs;
  }
  return bucket;
}

/**
 * Computes display-only quota state without mutating cached server UsageSummary.
 * When a 5H or 7D bucket's `resetTime` has already elapsed and no fresher cache has arrived,
 * restores that bucket's displayed remaining quota to 100% and clears its stale `resetTime`.
 */
export function resolveDisplayUsage(
  usage: UsageSummary | null,
  nowMs = Date.now()
): DisplayUsageState {
  if (!usage) {
    return { usage: null, hasLocalReset: false, nextResetAtMs: null };
  }
  const tracker: { hasLocalReset: boolean; earliestResetAtMs: number | null } = {
    hasLocalReset: false,
    earliestResetAtMs: null,
  };
  const groups = usage.groups.map((g) => ({
    ...g,
    buckets: g.buckets.map((b) => resolveQuotaBucketForDisplay(b, nowMs, tracker)!),
  }));
  const gemini5h = resolveQuotaBucketForDisplay(usage.gemini5h, nowMs, tracker);
  const geminiWeekly = resolveQuotaBucketForDisplay(usage.geminiWeekly, nowMs, tracker);
  const thirdParty5h = resolveQuotaBucketForDisplay(usage.thirdParty5h, nowMs, tracker);
  const thirdPartyWeekly = resolveQuotaBucketForDisplay(usage.thirdPartyWeekly, nowMs, tracker);

  if (!tracker.hasLocalReset) {
    return { usage, hasLocalReset: false, nextResetAtMs: tracker.earliestResetAtMs };
  }
  return {
    usage: {
      ...usage,
      groups,
      gemini5h,
      geminiWeekly,
      thirdParty5h,
      thirdPartyWeekly,
    },
    hasLocalReset: true,
    nextResetAtMs: tracker.earliestResetAtMs,
  };
}

export function quotaColorClass(remainingPercent: number): string {
  if (remainingPercent <= 15) return 'text-rose-400';
  if (remainingPercent <= 35) return 'text-amber-400';
  return 'text-emerald-400';
}

export function quotaBarClass(remainingPercent: number): string {
  if (remainingPercent <= 15) return 'bg-rose-500';
  if (remainingPercent <= 35) return 'bg-amber-500';
  return 'bg-emerald-500';
}

export function contextBarClass(usedPercent: number): string {
  if (usedPercent >= 85) return 'bg-rose-500';
  if (usedPercent >= 65) return 'bg-amber-500';
  return 'bg-sky-500';
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  const AudioCtx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
    sharedAudioCtx = new AudioCtx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function playNotificationChime(kind: 'permission' | 'done'): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    const now = ctx.currentTime;
    if (kind === 'permission') {
      osc.frequency.setValueAtTime(587.33, now);
      osc.frequency.setValueAtTime(880, now + 0.11);
    } else {
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.setValueAtTime(659.25, now + 0.09);
    }
    gain.gain.setValueAtTime(0.08, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
    osc.start(now);
    osc.stop(now + 0.3);
  } catch {
    // AudioContext may be blocked until first user gesture
  }
}

export function showBrowserNotification(title: string, body: string): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body, icon: '/icon.svg' });
  } catch {
    // Ignore on mobile browsers without SW notification support
  }
}
