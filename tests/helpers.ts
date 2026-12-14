import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ManagedSessionState } from '../server/session-manager.js';
import type { SessionSnapshot, UpdateJobStatus } from '../shared/protocol.js';
import {
  BASE_BUILD_INFO_REL_PATH,
  BASE_BUILD_INFO_SCHEMA_VERSION,
  computeDistArtifactsManifestSync,
} from '../server/update-service.js';

export async function writeTestBaseBuildInfo(
  dir: string,
  head: string,
  version = '0.1.0',
  dirty = false
): Promise<void> {
  const manifest = computeDistArtifactsManifestSync(path.join(dir, 'dist'));
  assert.equal(manifest.valid, true, `writeTestBaseBuildInfo requires valid dist in ${dir}: ${manifest.reason}`);
  await fs.writeFile(
    path.join(dir, BASE_BUILD_INFO_REL_PATH),
    JSON.stringify({
      schemaVersion: BASE_BUILD_INFO_SCHEMA_VERSION,
      head,
      version,
      dirty,
      builtAt: new Date().toISOString(),
      fileCount: manifest.fileCount,
      artifactsSha256: manifest.artifactsSha256,
      files: manifest.files,
    }),
    'utf8'
  );
}

export function makeEmptyManagedState(overrides: Partial<ManagedSessionState> = {}): ManagedSessionState {
  return {
    sessionId: 'sess-1',
    cwd: 'D:\\demo',
    title: 'New',
    isRunning: true,
    stateVersion: 0,
    activePromptCount: 1,
    isReplaying: false,
    silentRehydrate: false,
    pendingLocalPromptTexts: [],
    lastActiveAt: Date.now(),
    usage: null,
    configOptions: [],
    modes: null,
    acpCommands: [],
    messages: [],
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    subscribers: new Set(),
    lastError: null,
    ...overrides,
  };
}

export function makeMetricsChatFixture(long = false): SessionSnapshot {
  const timestamp = '2026-12-03T11:00:02Z';
  const progress = long ? '这是一条用于检查窄屏换行和页脚对齐的进度消息。'.repeat(9) : '进度消息。';
  const result = long ? '检查完成，整轮统计不能用作单段统计。'.repeat(11) : '检查完成。';
  return {
    sessionId: 'fixture', cwd: 'C:/fixture', title: 'Metrics fixture', isRunning: false,
    usage: null, configOptions: [], modes: null, availableCommands: [], pendingPermissions: [], pendingElicitations: [],
    messages: [
      { id: 'prompt', role: 'user', blocks: [{ id: 'prompt-text', kind: 'text', text: '请报告进度和结果。' }] },
      {
        id: 'answer', role: 'assistant', durationMs: 3500, completedAt: timestamp,
        requestMetrics: [{ firstTextLatencyMs: 1234, cacheReadTokens: 120000, cacheWriteTokens: 0, outputTokens: 460 }],
        blocks: [
          { id: 'progress', kind: 'text', text: progress, timestamp, elapsedMs: 1550 },
          { id: 'check', kind: 'tool', tool: { toolCallId: 'check', name: 'fixture', title: '检查 fixture', status: 'completed' } },
          { id: 'final', kind: 'text', text: result, timestamp, elapsedMs: 3500, isTurnFinal: true },
        ],
      },
      {
        id: 'history', role: 'assistant', blocks: [{ id: 'history-text', kind: 'text', text: '没有统计的历史消息。' }],
      },
      {
        id: 'tool-ending', role: 'assistant', durationMs: 4200, completedAt: timestamp,
        requestMetrics: [{}, { cacheReadTokens: 0 }],
        blocks: [
          { id: 'tool-progress', kind: 'text', text: '本轮以工具结束。', timestamp, elapsedMs: 1800 },
          { id: 'last-tool', kind: 'tool', tool: { toolCallId: 'last-tool', name: 'fixture', title: '结束 fixture', status: 'completed' } },
        ],
      },
    ],
  };
}

export async function waitForUpdateTerminalState(
  svc: { getUpdateStatus(): UpdateJobStatus; isUpdating?: () => boolean },
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    waitWhileUpdating?: boolean;
    extraCondition?: () => boolean;
    label?: string;
  } = {}
): Promise<UpdateJobStatus> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  let status = svc.getUpdateStatus();
  while (
    status.state === 'running' ||
    (options.waitWhileUpdating && Boolean(svc.isUpdating?.())) ||
    (options.extraCondition ? options.extraCondition() : false)
  ) {
    if (Date.now() >= deadline) {
      const tail = (status.output || '').split(/\r?\n/).slice(-10).join('\n');
      throw new Error(
        `Timed out waiting for update terminal state${options.label ? ` (${options.label})` : ''} after ${timeoutMs}ms: ` +
          `state=${status.state} phase=${status.phase || ''} error=${status.error || ''}\n${tail}`
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
    status = svc.getUpdateStatus();
  }
  return status;
}
