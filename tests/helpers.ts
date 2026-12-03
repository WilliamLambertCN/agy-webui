import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ManagedSessionState } from '../server/session-manager.js';
import type { UpdateJobStatus } from '../shared/protocol.js';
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
