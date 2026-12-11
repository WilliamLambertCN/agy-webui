import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { AcpClient } from '../server/acp-client.js';
import { AttachmentError, AttachmentStore } from '../server/attachment-store.js';
import { AuthService } from '../server/auth.js';
import {
  CliBridge,
  extractSettingsModelPrefs,
  parseAgyModelsOutput,
  parseConversationsListSizes,
} from '../server/cli-bridge.js';
import { CompactionHistory } from '../server/compaction-history.js';
import { normalizeWorkspacePath, type ServerConfig } from '../server/config.js';
import { evaluateCliPermission } from '../server/permission-policy.js';
import { createApiRouter } from '../server/routes.js';
import {
  applyAcpSessionUpdate,
  clampToolOutput,
  selectAdaptiveTailMessages,
  SessionManager,
} from '../server/session-manager.js';
import { TURN_METRICS_FILE_NAME, TurnMetricsStore } from '../server/turn-metrics-store.js';
import { WorkspaceService } from '../server/workspace-service.js';
import { parseClientWsMessage, validateWsOrigin } from '../server/ws-guard.js';
import { SessionStateVersionTracker } from '../shared/protocol.js';
import { makeEmptyManagedState } from './helpers.js';

test('R08 & R25: applyAcpSessionUpdate handles steering queue, cross-message tool_call_update, and initial current_mode_update', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['first prompt', 'steer msg'] });

  // Deduplicates queued local prompts cleanly
  assert.equal(
    applyAcpSessionUpdate(state, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'first prompt' },
    }).length,
    0
  );

  // Assistant starts tool call in M1
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'npm test',
    status: 'in_progress',
  });
  assert.equal(state.messages.length, 1);
  const firstAssistantMsgId = state.messages[0].id;

  // Mid-turn user steering message M2 gets appended directly (as sendPrompt does)
  state.messages.push({
    id: 'msg_steer',
    role: 'user',
    timestamp: new Date().toISOString(),
    blocks: [{ id: 'blk_steer', kind: 'text', text: 'steer msg' }],
  });

  // Subsequent tool_call_update for call_1 must update M1 in place instead of creating a stub in M3
  const patches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'ok' },
  });
  assert.equal(state.messages.length, 2);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].kind, 'tool_upsert');
  if (patches[0].kind === 'tool_upsert') {
    assert.equal(patches[0].messageId, firstAssistantMsgId);
    assert.equal(patches[0].tool.status, 'completed');
  }

  // current_mode_update when modes was null still records currentModeId (R25)
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'current_mode_update',
    currentModeId: 'plan',
  });
  assert.equal(state.modes?.currentModeId, 'plan');
});

test('applyAcpSessionUpdate reduces streaming thoughts, text, tool calls, and usage cleanly', () => {
  const state = makeEmptyManagedState({ pendingLocalPromptTexts: ['hello'] });

  const echoPatches = applyAcpSessionUpdate(state, {
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'hello' },
  });
  assert.equal(echoPatches.length, 0);
  assert.equal(state.messages.length, 0);

  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Checking ' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'files...' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_1',
    name: 'run_command',
    title: 'git status',
    status: 'in_progress',
    rawInput: { CommandLine: 'git status' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_1',
    status: 'completed',
    rawOutput: { output: 'On branch main' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'All clean!' },
  });
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'usage_update',
    used: 524288,
    size: 1048576,
  });

  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].blocks.length, 3);
  assert.equal(state.messages[0].blocks[0].kind, 'thought');
  assert.equal((state.messages[0].blocks[0] as { text: string }).text, 'Checking files...');
  assert.equal(state.messages[0].blocks[1].kind, 'tool');
  const toolBlock = state.messages[0].blocks[1];
  assert.equal(toolBlock.kind, 'tool');
  assert.equal(toolBlock.tool.status, 'completed');
  assert.deepEqual(toolBlock.tool.rawInput, { CommandLine: 'git status' });
  assert.deepEqual(toolBlock.tool.rawOutput, { output: 'On branch main' });
  assert.equal(state.usage?.used, 524288);
  assert.equal(state.usage?.percentage, 50);
});

test('R06: SessionManager auto-rehydrates session in ACP after disconnect before sendPrompt/setMode', async () => {
  const { EventEmitter } = await import('node:events');
  const calls: string[] = [];
  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {},
    async request(method: string) {
      calls.push(method);
      if (method === 'session/new') {
        return {
          sessionId: 'sess-rehydrate-1',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          configOptions: [],
        };
      }
      if (method === 'session/load') {
        // Emit a replay message during rehydrate; must NOT duplicate existing messages
        fakeAcp.emit('notification', {
          method: 'session/update',
          params: {
            sessionId: 'sess-rehydrate-1',
            update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed' } },
          },
        });
        return { sessionId: 'sess-rehydrate-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  // Simulate ACP process crash/disconnect -> clears loadedInCurrentAcp
  fakeAcp.emit('status', { connected: false, version: '1.5.18', error: 'crashed' });
  calls.length = 0;

  // Next sendPrompt must transparently call session/load before session/prompt
  await mgr.sendPrompt('sess-rehydrate-1', 'after restart');
  assert.deepEqual(calls, ['session/load', 'session/prompt']);

  const snap = await mgr.loadOrGetSession('sess-rehydrate-1', 'D:\\Projects\\demo', false);
  // Only the new prompt should exist (silent rehydrate suppressed replay duplicate)
  assert.equal(snap.messages.length, 1);
});

test('SessionManager prefers fresh ACP session/list title over stale cached title after CLI /rename', async () => {
  const { EventEmitter } = await import('node:events');
  let acpTitle = 'Old Title';
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/list') {
        return {
          sessions: [
            {
              sessionId: 'sess-rename-1',
              cwd: '/D:/Projects/demo',
              title: acpTitle,
              updatedAt: '2026-11-28T05:37:00Z',
            },
          ],
        };
      }
      if (method === 'session/load') {
        return { sessionId: 'sess-rename-1', configOptions: [] };
      }
      if (method === 'session/close') {
        return {};
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  const loaded = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo');
  assert.equal(loaded.title, 'Old Title');

  // Simulate external CLI /rename
  acpTitle = '[agy-webui] feat & fix';
  const listAfterRename = await mgr.listSessions(undefined, true);
  assert.equal(listAfterRename[0].title, '[agy-webui] feat & fix');

  // In-memory active session snapshot should also reflect the renamed title immediately
  const cachedSnap = await mgr.loadOrGetSession('sess-rename-1', 'D:\\Projects\\demo', false);
  assert.equal(cachedSnap.title, '[agy-webui] feat & fix');
});

test('SessionManager handles ACP elicitation/create requests and returns accept content', async () => {
  const { EventEmitter } = await import('node:events');
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string) {
      if (method === 'session/new') {
        return { sessionId: 'sess-elicit-1', configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [
      { id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const },
    ],
    assertTrusted: () => ({
      id: '1',
      name: 'demo',
      path: 'D:\\Projects\\demo',
      normalizedPath: norm,
      exists: true,
      source: 'settings' as const,
    }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.createSession('D:\\Projects\\demo');

  let repliedPayload: unknown = null;
  fakeAcp.emit('serverRequest', {
    id: '1',
    method: 'elicitation/create',
    params: {
      sessionId: 'sess-elicit-1',
      toolCallId: 'call_ask_1',
      mode: 'form',
      message: 'The agent has 1 question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick one', oneOf: [{ const: '1', title: 'A' }] },
        },
      },
    },
    respond: (res: unknown) => {
      repliedPayload = res;
    },
    reject: () => {
      throw new Error('should not reject');
    },
  });

  const snap = await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(snap.pendingElicitations.length, 1);
  const reqId = snap.pendingElicitations[0].requestId;

  // getAllPendingInteractions exposes pending elicitations across sessions for refresh/reconnect hydration
  const allPendingBefore = mgr.getAllPendingInteractions();
  assert.equal(allPendingBefore.elicitations.length, 1);
  assert.equal(allPendingBefore.elicitations[0].requestId, reqId);

  const ok = mgr.respondElicitation('sess-elicit-1', reqId, 'accept', { q1: '1' });
  assert.equal(ok, true);
  assert.deepEqual(repliedPayload, { action: 'accept', content: { q1: '1' } });
  assert.equal(mgr.getAllPendingInteractions().elicitations.length, 0);
  assert.equal(fakeAcp.recycleCount, 0);

  // Now that session is idle, an explicit reload=true recycles ACP to reconcile fresh CLI turns from disk
  await mgr.loadOrGetSession('sess-elicit-1', 'D:\\Projects\\demo', true);
  assert.equal(fakeAcp.recycleCount, 1);
});

test('parseAgyModelsOutput collapses effort-suffixed slugs into base ACP model choices', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(sample), [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]);
});

test('parseConversationsListSizes extracts session disk sizes cleanly from agy conversations list stdout', () => {
  const sample = [
    'Saved conversations: 2 (total 44.0 MB)',
    '',
    'ID                                    SIZE     MODIFIED          STATUS  TITLE',
    '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-30 01:41  idle    [agy-webui] feat & fix',
    '5b87be64-b316-4c32-b6e2-ce4971029f9a  920 KB   2026-11-30 01:02  active  Tool Call Generation Request',
  ].join('\n');
  const map = parseConversationsListSizes(sample);
  assert.equal(map.size, 2);
  assert.equal(map.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(map.get('5b87be64-b316-4c32-b6e2-ce4971029f9a'), '920 KB');
});

test('SessionManager applies settings.json permissions (allow_once / reject_once / manual ask) and syncs approvalMode', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-perm-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        approvalMode: 'auto-edit',
        permissions: {
          allow: ['write_file(*)', 'command(*)'],
          deny: ['read_file(*.env*)'],
          ask: ['command(regex:(?is)^.*?\\bgit\\b.*\\s+push\\b.*)', 'write_file(../*)'],
        },
      }),
      'utf8'
    );

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-perm-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const created = await mgr.createSession(tmpDir);
    // approvalMode: "auto-edit" automatically aligned ACP mode to "accept-edits"
    assert.deepEqual(modeChanges, ['accept-edits']);
    assert.equal(created.modes?.currentModeId, 'accept-edits');

    const stdOptions = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];

    // 1. Safe workspace edit -> auto-allowed with allow_once (never allow_always, no pending popup)
    let editReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 10,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c1', kind: 'edit', title: 'Edit app.ts', rawInput: { Path: path.join(tmpDir, 'app.ts') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        editReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(editReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 2. Denied .env read -> auto-denied with reject_once
    let denyReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 11,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c2', kind: 'read', title: 'Read .env', rawInput: { Path: path.join(tmpDir, '.env') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        denyReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(denyReply, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 3. Dangerous `git push` -> NOT auto-approved, queued in pendingPermissions for manual approval
    let askReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 12,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm-1',
        toolCall: { toolCallId: 'c3', kind: 'execute', title: 'git push origin main', rawInput: { CommandLine: 'git push origin main' } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        askReply = r;
      },
      reject: () => {},
    });
    assert.equal(askReply, null);
    const snap = await mgr.loadOrGetSession('sess-perm-1', tmpDir, false);
    assert.equal(snap.pendingPermissions.length, 1);
    assert.equal(snap.pendingPermissions[0].toolCall.title, 'git push origin main');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Turbo mode (toolPermission=always-proceed) auto-allows tools unless blocked by explicit deny or ask rules', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-turbo-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        approvalMode: 'auto',
        toolPermission: 'always-proceed',
        permissions: {
          deny: ['read_file(*.env*)'],
          ask: ['command(regex:(?is)^.*?\\bgit\\b.*\\s+push\\b.*)'],
        },
      }),
      'utf8'
    );

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-turbo-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
                { id: 'auto', name: 'Auto' },
                { id: 'plan', name: 'Plan' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const created = await mgr.createSession(tmpDir);
    assert.deepEqual(modeChanges, ['auto']);
    assert.equal(created.modes?.currentModeId, 'auto');

    const stdOptions = [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ];

    // 1. General command with no allow rule is auto-approved under Turbo
    let cmdReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 20,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-turbo-1',
        toolCall: { toolCallId: 't1', kind: 'execute', title: 'npm test', rawInput: { CommandLine: 'npm test' } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        cmdReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(cmdReply, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 2. Explicit deny rule still wins
    let denyReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 21,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-turbo-1',
        toolCall: { toolCallId: 't2', kind: 'read', title: 'Read .env', rawInput: { Path: path.join(tmpDir, '.env') } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        denyReply = r;
      },
      reject: () => {},
    });
    assert.deepEqual(denyReply, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 3. Explicit ask rule still prompts
    let askReply: unknown = null;
    fakeAcp.emit('serverRequest', {
      id: 22,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-turbo-1',
        toolCall: { toolCallId: 't3', kind: 'execute', title: 'git push', rawInput: { CommandLine: 'git push origin main' } },
        options: stdOptions,
      },
      respond: (r: unknown) => {
        askReply = r;
      },
      reject: () => {},
    });
    assert.equal(askReply, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-02: createSession preserves explicit Default mode even when settings.json has approvalMode auto-edit', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r202-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ approvalMode: 'auto-edit' }), 'utf8');

    const modeChanges: string[] = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return {
            sessionId: 'sess-mode-1',
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'accept-edits', name: 'Accept edits' },
              ],
            },
            configOptions: [],
          };
        }
        if (method === 'session/set_mode') {
          modeChanges.push(String(params.modeId));
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    const snap = await mgr.createSession(tmpDir, { mode: 'default' });
    assert.deepEqual(modeChanges, []);
    assert.equal(snap.modes?.currentModeId, 'default');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-04 & R2-05: clampToolOutput truncates large object/diff payloads and reload failure restores prior state', async () => {
  const bigStr = 'x'.repeat(200_000);
  const clampedObj = clampToolOutput({ output: bigStr }) as { output: string };
  assert.ok(clampedObj.output.length < 135_000);
  assert.ok(clampedObj.output.includes('truncated'));

  const state = makeEmptyManagedState();
  applyAcpSessionUpdate(state, {
    sessionUpdate: 'tool_call',
    toolCallId: 'diff_1',
    name: 'edit_file',
    content: [{ type: 'diff', path: 'a.ts', oldText: bigStr, newText: bigStr }],
  });
  const block = state.messages[0].blocks[0];
  assert.equal(block.kind, 'tool');
  if (block.kind === 'tool' && block.tool.content?.[0]) {
    assert.ok((block.tool.content[0].oldText || '').length < 135_000);
    assert.ok((block.tool.content[0].newText || '').length < 135_000);
  }

  // Concurrent loading blocks recycle, and non-recycle reload failure restores previous session state
  const { EventEmitter } = await import('node:events');
  let failSecondLoad = false;
  const fakeAcp = Object.assign(new EventEmitter(), {
    recycleCount: 0,
    async recycle() {
      this.recycleCount += 1;
    },
    async request(method: string, params: Record<string, unknown>) {
      if (method === 'session/load') {
        if (params.sessionId === 'sess-a' && failSecondLoad) {
          throw new Error('transient load timeout');
        }
        return { sessionId: String(params.sessionId), configOptions: [] };
      }
      return {};
    },
  });
  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo');
  failSecondLoad = true;

  // Simulate another session actively loading so recycle is skipped and fallback close+load fails
  const pendingLoadB = new Promise<never>(() => {});
  (mgr as unknown as { loadingPromises: Map<string, Promise<unknown>> }).loadingPromises.set('sess-b', pendingLoadB);
  await assert.rejects(() => mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', true), /transient load timeout/);
  assert.equal(fakeAcp.recycleCount, 0);

  // Previous state for sess-a must still be intact in memory
  const restored = await mgr.loadOrGetSession('sess-a', 'D:\\Projects\\demo', false);
  assert.equal(restored.sessionId, 'sess-a');
});

test('R2-09: WorkspaceService allows ..notes.md, CliBridge caches/cools down usage, and AcpClient rejects pending on recycle', async () => {
  // 1. WorkspaceService allows filenames starting with `..` inside workspace while blocking `../escape`
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r209-'));
  try {
    const dotDotFile = path.join(tmpDir, '..notes.md');
    await fs.writeFile(dotDotFile, '# hello\n', 'utf8');
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent.json'),
      applyCliPermissions: true,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const ws = new WorkspaceService(cfg);
    const preview = await ws.readFilePreview('..notes.md', tmpDir);
    assert.equal(preview.content, '# hello\n');

    // 2. CliBridge.getUsage preserves valid cache during 60s cooldown and handles negative cache on error
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    let shouldFail = false;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      if (shouldFail) {
        return { fetchedAt: new Date().toISOString(), groups: [], error: 'network error' };
      }
      return {
        fetchedAt: new Date().toISOString(),
        groups: [{ name: 'Gemini', buckets: [] }],
      };
    };
    const first = await cli.getUsage(false);
    assert.equal(first.groups.length, 1);
    assert.equal(fetchCount, 1);
    // Forced refresh within 60s cooldown returns cached value without re-fetching
    await cli.getUsage(true);
    assert.equal(fetchCount, 1);

    // Future fetchedAt (clock skew) should NOT block forced refresh
    (cli as unknown as { cachedUsage: { value: { fetchedAt: string; groups: unknown[] }; expiresAt: number } }).cachedUsage.value.fetchedAt =
      new Date(Date.now() + 120_000).toISOString();
    shouldFail = true;
    const afterFail = await cli.getUsage(true);
    assert.equal(fetchCount, 2);
    // Preserves previous valid groups while surfacing error
    assert.equal(afterFail.groups.length, 1);
    assert.equal(afterFail.error, 'network error');

    // 3. AcpClient rejects all pending RPCs cleanly on dispose()
    const client = new AcpClient({ agyBin: 'agy' });
    let rejectedReason = '';
    (client as unknown as { pending: Map<number, { resolve: () => void; reject: (e: Error) => void; method: string }> }).pending.set(1, {
      resolve: () => {},
      reject: (e: Error) => {
        rejectedReason = e.message;
      },
      method: 'session/prompt',
    });
    client.dispose();
    assert.match(rejectedReason, /shutting down/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R3-05: AcpClient handleStdoutLine correlates responses, dispatches notifications & serverRequests, and rejects unhandled methods', async () => {
  const client = new AcpClient({ agyBin: 'agy' });
  const written: Array<Record<string, unknown>> = [];
  // Inject a mock writable stdin to observe JSON-RPC replies without spawning a real process
  (client as unknown as { proc: { stdin: { writable: boolean; write: (s: string) => void } } }).proc = {
    stdin: {
      writable: true,
      write: (s: string) => {
        written.push(JSON.parse(s.trim()) as Record<string, unknown>);
      },
    },
  };
  const feed = (line: string) =>
    (client as unknown as { handleStdoutLine: (l: string) => void }).handleStdoutLine(line);

  // 1. Malformed / blank lines are ignored safely
  feed('');
  feed('not valid json {');

  // 2. Pending RPC resolves on matching result and rejects on matching error
  const pendingMap = (
    client as unknown as {
      pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>;
    }
  ).pending;

  const p1 = new Promise<unknown>((resolve, reject) => pendingMap.set(7, { resolve, reject, method: 'session/new' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { sessionId: 's-ok' } }));
  assert.deepEqual(await p1, { sessionId: 's-ok' });

  const p2 = new Promise<unknown>((resolve, reject) => pendingMap.set(8, { resolve, reject, method: 'session/load' }));
  feed(JSON.stringify({ jsonrpc: '2.0', id: 8, error: { code: -32000, message: 'boom' } }));
  await assert.rejects(() => p2, /ACP session\/load error \(-32000\): boom/);

  // 3. Notifications emit `notification` event
  const notifs: Array<{ method: string; params: Record<string, unknown> }> = [];
  client.on('notification', (n) => notifs.push(n));
  feed(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-ok' } }));
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].method, 'session/update');

  // 4. Unhandled serverRequest returns JSON-RPC -32601 automatically
  feed(JSON.stringify({ jsonrpc: '2.0', id: 'req-unhandled', method: 'unknown/method', params: {} }));
  assert.equal(written.length, 1);
  assert.equal(written[0].id, 'req-unhandled');
  assert.equal((written[0].error as { code: number }).code, -32601);

  // 5. Handled serverRequest sends result exactly once even if respond() is called twice
  client.on('serverRequest', (evt: { respond: (r: unknown) => void }) => {
    evt.respond({ ok: true });
    evt.respond({ ok: false });
  });
  feed(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'session/request_permission', params: { sessionId: 's-ok' } }));
  assert.equal(written.length, 2);
  assert.deepEqual(written[1], { jsonrpc: '2.0', id: 42, result: { ok: true } });
});

test('Model & thought_level preferences persist across settings.json, session switches, reloads, rehydrate, and restarts', async () => {
  const { EventEmitter } = await import('node:events');

  const modelChoices = [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ];

  // 1. extractSettingsModelPrefs handles display names, suffixed slugs, fixed-effort models, and standalone effort keys
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon (XHigh)' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'claude-opus-5-5-xhigh' }, modelChoices), {
    model: 'claude-opus-5-5',
    thoughtLevel: 'xhigh',
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'gpt-oss-120b-medium' }, modelChoices), {
    model: 'gpt-oss-120b-medium',
    thoughtLevel: undefined,
  });
  assert.deepEqual(extractSettingsModelPrefs({ model: 'Gemini 4 Neon', effort: 'extra' }, modelChoices), {
    model: 'gemini-4-neon',
    thoughtLevel: 'xhigh',
  });

  // 2. End-to-end SessionManager preservation across switches, reload, disconnect/rehydrate, and server restart
  const makeDefaultOptions = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: modelVal,
      options: modelChoices,
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: thoughtVal,
      options:
        modelVal === 'gpt-oss-120b-medium'
          ? [{ value: 'medium', name: 'Medium' }]
          : [
              { value: 'low', name: 'Low' },
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
    },
  ];

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-prefs-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const perSessionState = new Map<string, { model: string; thought: string }>();
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Simulate real `agy acp` behavior: session/load ALWAYS resets to gemini-4-neon + high!
          perSessionState.set(sid, { model: 'gemini-4-neon', thought: 'high' });
          return { sessionId: sid, configOptions: makeDefaultOptions('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const sid = String(params.sessionId);
          const configId = String(params.configId);
          const value = String(params.value);
          setConfigCalls.push({ sessionId: sid, configId, value });
          const cur = perSessionState.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
          if (configId === 'model') {
            cur.model = value;
            if (value === 'gpt-oss-120b-medium') cur.thought = 'medium';
          } else if (configId === 'thought_level') {
            cur.thought = value;
          }
          perSessionState.set(sid, cur);
          return { configOptions: makeDefaultOptions(cur.model, cur.thought) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    // 2a. First load with no client prefs picks up settings.json `XHigh` instead of ACP's `high`
    const s1 = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2b. User explicitly switches sess-1 -> claude-opus-5-5 + medium; learned defaults for NEW drafts MUST stay settings.json (Neon + XHigh)
    await mgr.setConfigOption('sess-1', 'model', 'claude-opus-5-5');
    await mgr.setConfigOption('sess-1', 'thought_level', 'medium');
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'model')?.currentValue,
      'gemini-4-neon'
    );
    assert.equal(
      mgr.getLearnedDefaults().configOptions?.find((o) => o.id === 'thought_level')?.currentValue,
      'xhigh'
    );

    // 2c. Opening an unconfigured sess-2 uses settings.json (Neon + XHigh) and is NOT overwritten by sess-1
    const s2 = await mgr.loadOrGetSession('sess-2', tmpDir);
    assert.equal(s2.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
    assert.equal(s2.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

    // 2c-2. Sending a prompt on unconfigured sess-2 locks in its active Neon + XHigh,
    //       so even if settings.json later changes, sess-2 retains Neon + XHigh on reload!
    await mgr.sendPrompt('sess-2', 'lock in defaults');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (Low)' }), 'utf8');
    const s2AfterSettingsChange = await mgr.loadOrGetSession('sess-2', tmpDir, true);
    assert.equal(s2AfterSettingsChange.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');
    // Restore settings.json back to XHigh for remaining assertions
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    // 2d. Switching back to sess-1 still keeps sess-1's OWN claude-opus-5-5 + medium
    const s1Again = await mgr.loadOrGetSession('sess-1', tmpDir);
    assert.equal(s1Again.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Again.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2e. Manual sync (`reload=true`) on sess-1 preserves sess-1's model & thought_level even after ACP resets to high
    const s1Reloaded = await mgr.loadOrGetSession('sess-1', tmpDir, true);
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'model')?.currentValue, 'claude-opus-5-5');
    assert.equal(s1Reloaded.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');

    // 2f. ACP crash + transparent rehydrate on sendPrompt re-applies sess-1's OWN model & thought_level
    fakeAcp.emit('status', { connected: false, version: '1.5.19', error: 'crashed' });
    setConfigCalls.length = 0;
    await mgr.sendPrompt('sess-1', 'continue');
    assert.deepEqual(
      setConfigCalls.map((c) => `${c.configId}=${c.value}`),
      ['model=claude-opus-5-5', 'thought_level=medium']
    );

    // 2g. Simulated server restart (fresh SessionManager) restores per-session browser localStorage prefs
    //     and gracefully skips unsupported thought_level when model only supports `medium`
    const freshMgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });
    const afterRestart = await freshMgr.loadOrGetSession('sess-3', tmpDir, false, {
      model: 'gpt-oss-120b-medium',
      thoughtLevel: 'xhigh',
    });
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'model')?.currentValue, 'gpt-oss-120b-medium');
    assert.equal(afterRestart.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'medium');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Quota refresh on turn completion respects cache TTL (no redundant fetch while fresh)', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-quota-turn-'));
  try {
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let fetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      fetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-q1', configOptions: [] };
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const refreshedResults: Array<unknown> = [];
    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      onTurnFinished: () => {
        void cli.refreshUsageIfStale().then((u) => {
          if (u) refreshedResults.push(u);
        });
      },
    });

    await mgr.createSession(tmpDir);

    // 1. First completed turn sees empty cache -> fetches once
    await mgr.sendPrompt('sess-q1', 'turn 1');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 2. Second completed turn within 5 min TTL -> cache is fresh, zero fetches
    await mgr.sendPrompt('sess-q1', 'turn 2');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(refreshedResults.length, 1);

    // 3. After cache TTL + backoff window expire -> next completed turn fetches again
    const cliInternals = cli as unknown as { cachedUsage: { expiresAt: number }; lastUsageAttemptAt: number };
    cliInternals.cachedUsage.expiresAt = Date.now() - 1;
    cliInternals.lastUsageAttemptAt = Date.now() - 301_000;
    await mgr.sendPrompt('sess-q1', 'turn 3');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 2);
    assert.equal(refreshedResults.length, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G-02 & G-05: performLoadOrReload restores state on recycle failure; model switch preserves thought_level & cache-hit broadcasts', async () => {
  const { EventEmitter } = await import('node:events');
  let failRecycle = false;
  let failReloadAfterRecycle = false;
  const perSession = new Map<string, { model: string; thought: string }>();

  const makeOpts = (m = 'gemini-4-neon', t = 'high') => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: m,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: t,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
  ];

  const fakeAcp = Object.assign(new EventEmitter(), {
    async recycle() {
      if (failRecycle) throw new Error('recycle spawn timeout');
    },
    async request(method: string, params: Record<string, unknown>) {
      const sid = String(params.sessionId || '');
      if (method === 'session/load') {
        if (failReloadAfterRecycle) throw new Error('post-recycle load timeout');
        perSession.set(sid, { model: 'gemini-4-neon', thought: 'high' });
        return { sessionId: sid, configOptions: makeOpts('gemini-4-neon', 'high') };
      }
      if (method === 'session/set_config_option') {
        const cur = perSession.get(sid) || { model: 'gemini-4-neon', thought: 'high' };
        if (params.configId === 'model') {
          // Simulate ACP resetting thought_level back to high when switching models
          cur.model = String(params.value);
          cur.thought = 'high';
        } else if (params.configId === 'thought_level') {
          cur.thought = String(params.value);
        }
        perSession.set(sid, cur);
        return { configOptions: makeOpts(cur.model, cur.thought) };
      }
      return {};
    },
  });

  const norm = normalizeWorkspacePath('D:\\Projects\\demo');
  const fakeWorkspaces = {
    listTrusted: () => [{ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }],
    assertTrusted: () => ({ id: '1', name: 'demo', path: 'D:\\Projects\\demo', normalizedPath: norm, exists: true, source: 'settings' as const }),
  };

  const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
  await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo');

  // Attach mock subscriber to verify preservation & broadcasts
  const sentFrames: string[] = [];
  const mockWs = {
    OPEN: 1,
    readyState: 1,
    send: (s: string) => sentFrames.push(s),
    on: () => {},
  };
  await mgr.subscribe(mockWs as never, 'sess-g02', true);

  // G-02a: recycle() throws -> previousState & subscriber must survive
  failRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /recycle spawn timeout/);
  failRecycle = false;
  const afterRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterRecycleFail.sessionId, 'sess-g02');

  // G-02b: recycle() succeeds, then session/load throws -> previousState must STILL be restored
  failReloadAfterRecycle = true;
  await assert.rejects(() => mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', true), /post-recycle load timeout/);
  failReloadAfterRecycle = false;
  const afterPostRecycleFail = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(afterPostRecycleFail.sessionId, 'sess-g02');

  // G-05a: Set thought_level = xhigh on sess-g02, then switch model -> ACP resets to high, SessionManager replays xhigh!
  await mgr.setConfigOption('sess-g02', 'thought_level', 'xhigh');
  await mgr.setConfigOption('sess-g02', 'model', 'gemini-4-carbon');
  const snapAfterSwitch = await mgr.loadOrGetSession('sess-g02', 'D:\\Projects\\demo', false);
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-carbon');
  assert.equal(snapAfterSwitch.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'xhigh');

  // G-05b: Per-session isolation — sess-other is NOT modified by sess-g02's changes;
  //        only explicit per-session preferredConfig for sess-other aligns and broadcasts to its subscribers.
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo');
  const otherFrames: string[] = [];
  const otherWs = { OPEN: 1, readyState: 1, send: (s: string) => otherFrames.push(s), on: () => {} };
  await mgr.subscribe(otherWs as never, 'sess-other', true);
  await mgr.setConfigOption('sess-g02', 'thought_level', 'low');
  const otherUntouched = await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false);
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-neon');
  assert.equal(otherUntouched.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'high');
  assert.equal(otherFrames.length, 0);

  // Explicit per-session preferredConfig for sess-other updates sess-other & broadcasts metadata_update
  await mgr.loadOrGetSession('sess-other', 'D:\\Projects\\demo', false, { thoughtLevel: 'low' });
  assert.ok(otherFrames.some((f) => f.includes('"metadata_update"') && f.includes('"low"')));
});

test('G-04 & G-09: refreshUsageIfStale backs off full TTL on error without /credits; getGitDiff blocks sensitive files', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g04-'));
  try {
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: path.join(tmpDir, 'nonexistent-settings.json'),
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };

    // G-04a: refreshUsageIfStale passes includeCredits=false and honors full 300s backoff even after error
    const cli = new CliBridge(cfg);
    const calls: Array<{ includeCredits: boolean }> = [];
    (cli as unknown as { fetchUsageAndCredits: (inc?: boolean) => Promise<unknown> }).fetchUsageAndCredits = async (
      inc = true
    ) => {
      calls.push({ includeCredits: inc });
      return { fetchedAt: new Date().toISOString(), groups: [], error: 'upstream 429' };
    };

    const first = await cli.refreshUsageIfStale();
    assert.equal(first?.error, 'upstream 429');
    assert.deepEqual(calls, [{ includeCredits: false }]);

    // Even after the 15s negative cache expires, passive refreshUsageIfStale must STILL back off for full 300s!
    (cli as unknown as { cachedUsage: { expiresAt: number } }).cachedUsage.expiresAt = Date.now() - 1;
    const second = await cli.refreshUsageIfStale();
    assert.equal(second, null);
    assert.equal(calls.length, 1);

    // G-04b: runInfoCommand('usage') enforces cache & 60s cooldown
    let execCount = 0;
    (cli as unknown as { executeInfoCommand: (c: string) => Promise<unknown> }).executeInfoCommand = async (c) => {
      execCount += 1;
      return { command: c, status: 'SUCCESS', response: 'ok' };
    };
    await cli.runInfoCommand('usage', false);
    await cli.runInfoCommand('usage', true); // blocked by 60s cooldown
    assert.equal(execCount, 1);

    // G-09: WorkspaceService.getGitDiff blocks sensitive file paths (.env) with 403
    const ws = new WorkspaceService(cfg);
    await fs.writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');
    await assert.rejects(() => ws.getGitDiff(tmpDir, '.env'), /禁止查看敏感文件差异/);

    // G-10: parseClientWsMessage parses optional preferredConfig on subscribe
    const subParsed = parseClientWsMessage(
      JSON.stringify({
        type: 'subscribe',
        sessionId: 'sess-1',
        preferredConfig: { model: 'gemini-4-neon', thoughtLevel: 'xhigh' },
      })
    );
    assert.equal(subParsed.ok, true);
    if (subParsed.ok && subParsed.msg.type === 'subscribe') {
      assert.deepEqual(subParsed.msg.preferredConfig, { model: 'gemini-4-neon', thoughtLevel: 'xhigh' });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('G2-01, G2-02, G2-03, G2-04: WS upgrade auth/origin & server rollback, baseline catalog isolation, deep missing path fail-closed, clock-rollback backoff', async () => {
  const { EventEmitter } = await import('node:events');

  // 1. G2-02: Switching a session to fixed-effort gpt-oss-120b-medium MUST NOT shrink getLearnedDefaults() thought_level options
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-g2-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (XHigh)' }), 'utf8');

    const fullChoices = [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ];
    const makeOpts = (modelVal = 'gemini-4-neon', thoughtVal = 'high') => [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelVal, options: fullChoices },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: thoughtVal,
        options:
          modelVal === 'gpt-oss-120b-medium'
            ? [{ value: 'medium', name: 'Medium' }]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ],
      },
    ];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: makeOpts('gemini-4-neon', 'high') };
        }
        if (method === 'session/set_config_option') {
          const val = String(params.value);
          if (params.configId === 'model' && val === 'gpt-oss-120b-medium') {
            return { configOptions: makeOpts('gpt-oss-120b-medium', 'medium') };
          }
          return { configOptions: makeOpts('gemini-4-neon', val) };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
    });

    await mgr.loadOrGetSession('sess-fixed', tmpDir);
    await mgr.setConfigOption('sess-fixed', 'model', 'gpt-oss-120b-medium');

    // Learned defaults for NEW drafts must still expose Gemini 4 Neon + all 4 thought levels (with XHigh selected)
    const defaults = mgr.getLearnedDefaults();
    const defModel = defaults.configOptions?.find((o) => o.id === 'model');
    const defThought = defaults.configOptions?.find((o) => o.id === 'thought_level');
    assert.equal(defModel?.currentValue, 'gemini-4-neon');
    assert.equal(defThought?.currentValue, 'xhigh');
    assert.equal(defThought?.options.length, 4);

    // 2. G2-03: 35-level deep non-existent path exceeds climb depth and fails closed to ask
    const deepSegments = Array.from({ length: 35 }, (_, i) => `d${i}`);
    const deepPath = path.join(tmpDir, ...deepSegments, 'file.ts');
    assert.equal(
      evaluateCliPermission(
        { sessionCwd: tmpDir, kind: 'edit', toolName: 'write_file', rawInput: { Path: deepPath } },
        { allow: ['write_file(*)'], deny: [], ask: [] }
      ).action,
      'ask'
    );

    // 3. G2-04: Clock rollback (lastUsageAttemptAt in future) must not wedge refreshUsageIfStale
    const cfg: ServerConfig = {
      host: '127.0.0.1',
      port: 3080,
      authToken: 'test-token-strong-12345',
      authTokenGenerated: false,
      authTokenWeak: false,
      authTokenFile: path.join(tmpDir, '.agy-webui.token'),
      allowedOrigins: [],
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      extraWorkspaces: [tmpDir],
      processPerSession: false,
      quotaCacheTtlMs: 300_000,
      projectRoot: tmpDir,
      childEnv: process.env,
      proxySummary: 'none',
    };
    const cli = new CliBridge(cfg);
    let clockFetchCount = 0;
    (cli as unknown as { fetchUsageAndCredits: () => Promise<unknown> }).fetchUsageAndCredits = async () => {
      clockFetchCount += 1;
      return { fetchedAt: new Date().toISOString(), groups: [{ name: 'Gemini', buckets: [] }] };
    };
    (cli as unknown as { lastUsageAttemptAt: number }).lastUsageAttemptAt = Date.now() + 120_000;
    const afterClockRollback = await cli.refreshUsageIfStale();
    assert.ok(afterClockRollback);
    assert.equal(clockFetchCount, 1);

    // 4. G2-01 & G2-06: Real HTTP + WebSocket Upgrade integration test (Origin 403, Auth 401, Auth OK + set_config rollback)
    const auth = new AuthService('strong-ws-test-token-99999');
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      if (!validateWsOrigin(req.headers.origin, req.headers.host, [])) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      if (!auth.isAuthenticatedRequest(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const parsed = parseClientWsMessage(raw.toString('utf8'));
          if (!parsed.ok) return;
          if (parsed.msg.type === 'set_config') {
            ws.send(JSON.stringify({ type: 'error', sessionId: parsed.msg.sessionId, message: 'rejected' }));
            const snap = mgr.getCachedSnapshot(parsed.msg.sessionId);
            if (snap) ws.send(JSON.stringify({ type: 'session_snapshot', snapshot: snap }));
          }
        });
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

      // Cross-origin rejected with 403
      const badOriginCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } });
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(badOriginCode, 403);

      // Unauthenticated rejected with 401
      const unauthCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(wsUrl);
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode || 0));
      });
      assert.equal(unauthCode, 401);

      // Authenticated same-origin succeeds; failed set_config receives error + authoritative session_snapshot rollback
      const cookieVal = auth.createSessionCookieValue();
      const received: Array<{ type: string; sessionId?: string }> = [];
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          headers: {
            Origin: `http://127.0.0.1:${addr.port}`,
            Cookie: `agy_webui_session=${cookieVal}`,
          },
        });
        ws.on('error', reject);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'set_config', sessionId: 'sess-fixed', configId: 'model', value: 'bad' }));
        });
        ws.on('message', (data) => {
          received.push(JSON.parse(data.toString('utf8')) as { type: string; sessionId?: string });
          if (received.length === 2) {
            ws.close();
            resolve();
          }
        });
      });
      assert.deepEqual(
        received.map((m) => m.type),
        ['error', 'session_snapshot']
      );
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R7-04: CliBridge.getConversationSizes applies failure negative-cache, stale-while-revalidate, and bounded wait budget', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // 1. Failure negative-cache prevents repeated subprocess retries for 60s
  let calls = 0;
  let mode: 'fail' | 'slow' | 'fast' = 'fail';
  let slowResolve: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = async () => {
    calls += 1;
    if (mode === 'fail') throw new Error('simulated cli failure');
    if (mode === 'slow') {
      return new Promise<string>((resolve) => {
        slowResolve = resolve;
      });
    }
    return '0650ea73-80b0-4a8b-9d93-dad40baa8ded  43.1 MB  2026-11-29 18:10  Demo\n';
  };

  const rFail1 = await cli.getConversationSizes(false);
  assert.equal(rFail1.size, 0);
  assert.equal(calls, 1);

  // Second call hits 60s negative cache -> zero additional subprocess spawns
  const rFail2 = await cli.getConversationSizes(false);
  assert.equal(rFail2.size, 0);
  assert.equal(calls, 1);

  // 2. Bounded maxWaitMs (including 0ms non-blocking mode) returns fallback fast while letting background warm finish
  mode = 'slow';
  const tZeroStart = Date.now();
  const rZero = await cli.getConversationSizes(true, 0);
  assert.equal(rZero.size, 0);
  assert.ok(Date.now() - tZeroStart < 50);
  assert.equal(calls, 2);

  const tStart = Date.now();
  const rSlow = await cli.getConversationSizes(true, 40);
  assert.equal(rSlow.size, 0);
  assert.ok(Date.now() - tStart < 300);
  assert.equal(calls, 2); // Reuses in-flight refresh started by the 0ms call

  // Complete slow background fetch -> cache is now warm
  assert.ok(slowResolve);
  (slowResolve as (v: string) => void)('0650ea73-80b0-4a8b-9d93-dad40baa8ded  12.5 MB  2026-11-29 18:10  Demo\n');
  await new Promise((r) => setTimeout(r, 20));
  const rWarm = await cli.getConversationSizes(false);
  assert.equal(rWarm.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  assert.equal(calls, 2);

  // 3. Stale-while-revalidate serves stale snapshot immediately and updates cache in background
  mode = 'fast';
  (cli as unknown as { cachedConversationSizes: { value: Map<string, string>; expiresAt: number } }).cachedConversationSizes.expiresAt =
    Date.now() - 1;
  const rStale = await cli.getConversationSizes(false);
  assert.equal(rStale.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '12.5 MB');
  await new Promise((r) => setTimeout(r, 20));
  const rRefreshed = await cli.getConversationSizes(false);
  assert.equal(rRefreshed.get('0650ea73-80b0-4a8b-9d93-dad40baa8ded'), '43.1 MB');
  assert.equal(calls, 3);
});

test('Session adaptive pagination, cursor slicing, and lazy ToolCall detail endpoint', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-page-'));
  try {
    // 1. Adaptive window selects 2 messages when the latest turn already fills >= 1.5 screens,
    //    and expands up to 10 messages when recent turns are short
    const longHistory = Array.from({ length: 12 }, (_, idx) => ({
      id: `lm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [
        {
          id: `lb_${idx + 1}`,
          kind: 'text' as const,
          text: idx === 11 ? '详细分析行\n'.repeat(45) : `短消息 ${idx + 1}`,
        },
      ],
    }));
    const adaptiveLong = selectAdaptiveTailMessages(longHistory, 'mobile');
    assert.equal(adaptiveLong.length, 2);
    assert.equal(adaptiveLong[0].id, 'lm_11');
    assert.equal(adaptiveLong[1].id, 'lm_12');

    // Desktop profile loads wider minimum (>= 4 msgs) & expands further for short turns (up to 16)
    const adaptiveLongDesktop = selectAdaptiveTailMessages(longHistory, 'desktop');
    assert.ok(adaptiveLongDesktop.length >= 4);

    const shortHistory = Array.from({ length: 20 }, (_, idx) => ({
      id: `sm_${idx + 1}`,
      role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      timestamp: '2026-12-01T00:00:00.000Z',
      blocks: [{ id: `sb_${idx + 1}`, kind: 'text' as const, text: '好' }],
    }));
    const adaptiveShort = selectAdaptiveTailMessages(shortHistory, 'mobile');
    assert.equal(adaptiveShort.length, 10);
    assert.equal(adaptiveShort[0].id, 'sm_11');
    const adaptiveShortDesktop = selectAdaptiveTailMessages(shortHistory, 'desktop');
    assert.equal(adaptiveShortDesktop.length, 16);
    assert.equal(adaptiveShortDesktop[0].id, 'sm_5');

    // 2. End-to-end HTTP test: adaptive default, explicit limit, cursor paging, and lazy ToolCall detail fetch
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          for (let i = 1; i <= 55; i++) {
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: i % 2 === 1 ? 'user_message_chunk' : 'agent_message_chunk',
                  content: { type: 'text', text: `msg-${i}` },
                },
              },
            });
            if (i === 54) {
              fakeAcp.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tool-heavy-54',
                    name: 'read_file',
                    title: 'Read large file',
                    status: 'completed',
                    rawInput: { Path: 'src/index.ts' },
                    rawOutput: { content: 'huge output '.repeat(500) },
                  },
                },
              });
            }
          }
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    const auth = new AuthService('strong-page-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = { Authorization: 'Bearer strong-page-token-12345678' };

    try {
      // Default GET /api/sessions/:id uses adaptive window (10 short messages: 46..55) and strips tool details
      const resAuto = await fetch(`${base}/api/sessions/sess-page-1?cwd=${encodeURIComponent(tmpDir)}`, { headers });
      assert.equal(resAuto.status, 200);
      const snapAuto = (await resAuto.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string; tool?: Record<string, unknown> }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snapAuto.messages.length, 10);
      assert.equal(snapAuto.totalMessages, 55);
      assert.equal(snapAuto.hasMoreMessages, true);
      const toolMsg = snapAuto.messages.find((m) => m.blocks.some((b) => b.kind === 'tool'));
      assert.ok(toolMsg);
      const strippedTool = toolMsg.blocks.find((b) => b.kind === 'tool')?.tool;
      assert.equal(strippedTool?.toolCallId, 'tool-heavy-54');
      assert.equal(strippedTool?.detailOmitted, true);
      assert.equal(strippedTool?.rawOutput, undefined);
      assert.equal(strippedTool?.rawInput, undefined);

      // Lazy tool detail endpoint returns full rawInput/rawOutput on demand
      const resTool = await fetch(`${base}/api/sessions/sess-page-1/tools/tool-heavy-54`, { headers });
      assert.equal(resTool.status, 200);
      const toolDetail = (await resTool.json()) as { tool: { rawInput: unknown; rawOutput: { content: string } } };
      assert.deepEqual(toolDetail.tool.rawInput, { Path: 'src/index.ts' });
      assert.match(toolDetail.tool.rawOutput.content, /^huge output /);

      // Explicit limit=20 returns tail 20 messages (36..55)
      const res1 = await fetch(`${base}/api/sessions/sess-page-1?limit=20`, { headers });
      assert.equal(res1.status, 200);
      const snap1 = (await res1.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(snap1.messages.length, 20);
      assert.equal(snap1.totalMessages, 55);
      assert.equal(snap1.hasMoreMessages, true);
      assert.equal(snap1.messages[0].blocks[0].text, 'msg-36');
      assert.equal(snap1.messages[19].blocks[0].text, 'msg-55');

      // Append a live tail message before fetching older page -> cursor stays exact with zero shift
      await mgr.sendPrompt('sess-page-1', 'live-msg-56');

      // Page 2: before msg-36 -> gets msg-16..msg-35
      const res2 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(snap1.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res2.status, 200);
      const page2 = (await res2.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        totalMessages: number;
        hasMoreMessages: boolean;
      };
      assert.equal(page2.messages.length, 20);
      assert.equal(page2.totalMessages, 56);
      assert.equal(page2.hasMoreMessages, true);
      assert.equal(page2.messages[0].blocks[0].text, 'msg-16');
      assert.equal(page2.messages[19].blocks[0].text, 'msg-35');

      // Page 3: before msg-16 -> gets remaining msg-1..msg-15 with hasMoreMessages=false
      const res3 = await fetch(
        `${base}/api/sessions/sess-page-1/messages?before=${encodeURIComponent(page2.messages[0].id)}&limit=20`,
        { headers }
      );
      assert.equal(res3.status, 200);
      const page3 = (await res3.json()) as {
        messages: Array<{ id: string; blocks: Array<{ kind: string; text?: string }> }>;
        hasMoreMessages: boolean;
      };
      assert.equal(page3.messages.length, 15);
      assert.equal(page3.hasMoreMessages, false);
      assert.equal(page3.messages[0].blocks[0].text, 'msg-1');
      assert.equal(page3.messages[14].blocks[0].text, 'msg-15');

      // limit=0 returns full history for backward compatibility
      const resAll = await fetch(`${base}/api/sessions/sess-page-1?limit=0`, { headers });
      const snapAll = (await resAll.json()) as { messages: unknown[]; hasMoreMessages: boolean };
      assert.equal(snapAll.messages.length, 56);
      assert.equal(snapAll.hasMoreMessages, false);

      // WS subscribe accepts messageLimit: 'auto'
      const subAuto = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 'auto' }));
      assert.equal(subAuto.ok, true);
      if (subAuto.ok && subAuto.msg.type === 'subscribe') {
        assert.equal(subAuto.msg.messageLimit, 'auto');
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Attachments: upload, XSS-safe download headers, lazy-loaded history blocks, ACP image/resource/file routing, and WS guard', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-att-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);

  try {
    // WS guard accepts sync_quota, subscribe.messageLimit, valid 24-hex attachmentIds, and rejects bad IDs
    assert.deepEqual(parseClientWsMessage(JSON.stringify({ type: 'sync_quota' })), {
      ok: true,
      msg: { type: 'sync_quota' },
    });
    const subOk = parseClientWsMessage(JSON.stringify({ type: 'subscribe', sessionId: 's1', messageLimit: 20 }));
    assert.equal(subOk.ok, true);
    if (subOk.ok && subOk.msg.type === 'subscribe') {
      assert.equal(subOk.msg.messageLimit, 20);
    }
    assert.equal(
      parseClientWsMessage(
        JSON.stringify({ type: 'prompt', sessionId: 's1', text: 'hi', attachmentIds: ['../etc/passwd'] })
      ).ok,
      false
    );

    const sentPrompts: Array<Array<Record<string, unknown>>> = [];
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') return { sessionId: 'sess-att-1', configOptions: [] };
        if (method === 'session/prompt') {
          sentPrompts.push(params.prompt as Array<Record<string, unknown>>);
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('strong-att-token-12345678');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent', processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeader = { Authorization: 'Bearer strong-att-token-12345678' };

    try {
      // 1. Upload PNG raster image -> inline served safely
      const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
      const upPng = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'shot.png', 'X-File-Mime': 'image/png' },
        body: pngBytes,
      });
      assert.equal(upPng.status, 201);
      const pngMeta = (await upPng.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pngMeta.kind, 'image');
      assert.equal(pngMeta.isText, false);

      const getPng = await fetch(`${base}/api/attachments/${pngMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getPng.status, 200);
      assert.match(String(getPng.headers.get('content-disposition')), /^inline;/i);
      assert.equal(getPng.headers.get('x-content-type-options'), 'nosniff');

      // 2. Upload SVG (potential XSS vector) -> classified as text file, download forces attachment + sandbox!
      const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const upSvg = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'icon.svg', 'X-File-Mime': 'image/svg+xml' },
        body: Buffer.from(svgText, 'utf8'),
      });
      assert.equal(upSvg.status, 201);
      const svgMeta = (await upSvg.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(svgMeta.kind, 'file');
      assert.equal(svgMeta.isText, true);

      const getSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}`, { headers: authHeader });
      assert.equal(getSvg.status, 200);
      assert.match(String(getSvg.headers.get('content-disposition')), /^attachment;/i);
      assert.equal(getSvg.headers.get('content-security-policy'), 'sandbox');

      const previewSvg = await fetch(`${base}/api/attachments/${svgMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewSvg.status, 200);
      const previewJson = (await previewSvg.json()) as { content: string; displayPath: string };
      assert.equal(previewJson.content, svgText);
      assert.equal(previewJson.displayPath, 'icon.svg');

      // 3. Upload binary PDF -> isText=false, preview returns 415, download forces attachment + sandbox
      const pdfBytes = Buffer.from('%PDF-1.4\n\0\0binary', 'latin1');
      const upPdf = await fetch(`${base}/api/uploads`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'spec.pdf', 'X-File-Mime': 'application/pdf' },
        body: pdfBytes,
      });
      assert.equal(upPdf.status, 201);
      const pdfMeta = (await upPdf.json()) as { attachmentId: string; kind: string; isText: boolean };
      assert.equal(pdfMeta.kind, 'file');
      assert.equal(pdfMeta.isText, false);

      const previewPdf = await fetch(`${base}/api/attachments/${pdfMeta.attachmentId}?preview=1`, { headers: authHeader });
      assert.equal(previewPdf.status, 415);

      // 4. Send prompt with PNG + SVG text + PDF -> ACP gets image + embedded resource + temp disk path note,
      //    while snapshot UI blocks stay lazy (attachmentId only, zero inline base64 data)
      await mgr.createSession(tmpDir);
      await mgr.sendPrompt('sess-att-1', '请分析这三个附件', [], [
        pngMeta.attachmentId,
        svgMeta.attachmentId,
        pdfMeta.attachmentId,
      ]);
      assert.equal(sentPrompts.length, 1);
      const acpBlocks = sentPrompts[0];
      assert.equal(acpBlocks[0].type, 'text');
      assert.equal(acpBlocks[1].type, 'image');
      assert.equal(acpBlocks[2].type, 'resource');
      assert.equal((acpBlocks[2].resource as { text: string }).text, svgText);
      assert.equal(acpBlocks[3].type, 'text');
      assert.match(String(acpBlocks[3].text), /spec\.pdf/);

      const snap = mgr.getCachedSnapshot('sess-att-1');
      assert.ok(snap);
      const userBlocks = snap.messages[0].blocks;
      const imgBlock = userBlocks.find((b) => b.kind === 'image');
      assert.ok(imgBlock && imgBlock.kind === 'image');
      assert.equal(imgBlock.attachmentId, pngMeta.attachmentId);
      assert.equal(imgBlock.data, undefined); // Lazy-loaded: no inline base64 in snapshot!
      const fileBlocks = userBlocks.filter((b) => b.kind === 'file');
      assert.equal(fileBlocks.length, 2);

      // 5. Replayed ACP image chunk also converts to lazy attachmentId when AttachmentStore is provided
      const replayState = makeEmptyManagedState({ isReplaying: true, messages: [] });
      applyAcpSessionUpdate(
        replayState,
        {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
        },
        attachments
      );
      const replayedImg = replayState.messages[0].blocks[0];
      assert.equal(replayedImg.kind, 'image');
      if (replayedImg.kind === 'image') {
        assert.ok(replayedImg.attachmentId);
        assert.equal(replayedImg.data, undefined);
      }

      // 6. Historical images omitted by ACP session/load are lazily hydrated from brain/<uuid>/.user_uploaded
      //    while strictly rejecting paths outside .user_uploaded and NEVER deleting original files on dispose()
      const brainRoot = path.join(tmpDir, 'brain');
      const histSid = '0650ea73-80b0-4a8b-9d93-dad40baa8ded';
      const histUploadDir = path.join(brainRoot, histSid, '.user_uploaded');
      const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
      await fs.mkdir(histUploadDir, { recursive: true });
      await fs.mkdir(histLogsDir, { recursive: true });
      const histImg1 = path.join(histUploadDir, 'uploaded_media_0_100.png');
      const histImg2 = path.join(histUploadDir, 'uploaded_media_1_100.jpg');
      const outsideImg = path.join(tmpDir, 'outside.png');
      await fs.writeFile(histImg1, pngBytes);
      await fs.writeFile(histImg2, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      await fs.writeFile(outsideImg, pngBytes);

      const transcriptLine = JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        content:
          `<USER_REQUEST>\n看下这两张历史截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n` +
          `The user has uploaded 3 image(s):\n` +
          `- ${histImg1.replace(/\\/g, '/')}\n` +
          `- ${histImg2.replace(/\\/g, '/')}\n` +
          `- ${outsideImg.replace(/\\/g, '/')}\n` +
          `You can embed this image in an artifact.\n</ADDITIONAL_METADATA>`,
      });
      await fs.writeFile(path.join(histLogsDir, 'transcript_full.jsonl'), `${transcriptLine}\n`, 'utf8');

      const histAcp = Object.assign(new EventEmitter(), {
        async recycle() {},
        async request(method: string, params: Record<string, unknown>) {
          if (method === 'session/load') {
            // Simulate real agy acp v1.5.20: replays text ONLY, omitting user image blocks
            histAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: String(params.sessionId),
                update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这两张历史截图' } },
              },
            });
            return { sessionId: String(params.sessionId), configOptions: [] };
          }
          return {};
        },
      });
      const histStore = new AttachmentStore(path.join(tmpDir, 'hist-uploads'));
      const histMgr = new SessionManager(histAcp as never, fakeWorkspaces as never, {
        initialMetaWaitMs: 0,
        attachments: histStore,
        brainRoots: [brainRoot],
      });
      const histSnap = await histMgr.loadOrGetSession(histSid, tmpDir);
      const histImgBlocks = histSnap.messages[0].blocks.filter((b) => b.kind === 'image');
      assert.equal(histImgBlocks.length, 2); // Outside image strictly rejected
      for (const blk of histImgBlocks) {
        if (blk.kind === 'image') {
          assert.ok(blk.attachmentId);
          assert.equal(blk.data, undefined); // Lazy loaded
          const loadedBuf = await histStore.readBuffer(blk.attachmentId);
          assert.ok(loadedBuf && loadedBuf.length > 0);
        }
      }
      // Disposing AttachmentStore MUST NOT delete read-only historical .user_uploaded files
      histStore.dispose();
      assert.ok((await fs.stat(histImg1)).isFile());
      assert.ok((await fs.stat(histImg2)).isFile());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/sessions/:id/prompt returns 202 ACK immediately, auto-loads unloaded sessions, and validates inputs', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-http-prompt-'));
  const attachments = new AttachmentStore(path.join(tmpDir, 'uploads'));
  try {
    let releasePrompt: (() => void) | null = null;
    let acpLoadCount = 0;
    const acpPrompts: Array<{ sessionId: string; prompt: Array<Record<string, unknown>> }> = [];

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          acpLoadCount += 1;
          if (params.sessionId === 'missing-session-id') {
            throw new Error('Session not found: missing-session-id');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-unloaded-1', cwd: tmpDir, title: 'Unloaded Session' }],
          };
        }
        if (method === 'session/prompt') {
          acpPrompts.push({
            sessionId: String(params.sessionId),
            prompt: params.prompt as Array<Record<string, unknown>>,
          });
          // Stay pending until released so we prove HTTP 202 returns BEFORE the ACP turn finishes
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('prompt-ack-test-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer prompt-ack-test-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 1. Validation failures return 400 without loading ACP session
      const emptyRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(emptyRes.status, 400);
      assert.equal(acpLoadCount, 0);

      const badAttRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', attachmentIds: ['../bad'] }),
      });
      assert.equal(badAttRes.status, 400);
      assert.equal(acpLoadCount, 0);

      // 2. Non-existent session returns 404
      const missingRes = await fetch(`${base}/api/sessions/missing-session-id/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'hello', cwd: tmpDir }),
      });
      assert.equal(missingRes.status, 404);

      // 3. Unloaded valid session auto-loads and returns 202 IMMEDIATELY while ACP prompt is still running
      assert.equal(mgr.getCachedSnapshot('sess-unloaded-1'), null);
      const okRes = await fetch(`${base}/api/sessions/sess-unloaded-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '网络抖动也不能丢消息', cwd: tmpDir }),
      });
      assert.equal(okRes.status, 202);
      const ack = (await okRes.json()) as {
        ok: boolean;
        message: { id: string; role: string; blocks: Array<{ kind: string; text?: string }> };
      };
      assert.equal(ack.ok, true);
      assert.equal(ack.message.role, 'user');
      assert.equal(ack.message.blocks[0]?.text, '网络抖动也不能丢消息');

      // Turn is still active in background right after 202 ACK
      const duringSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(duringSnap);
      assert.equal(duringSnap.isRunning, true);
      assert.equal(duringSnap.messages.length, 1);
      assert.equal(duringSnap.messages[0].id, ack.message.id);
      assert.equal(acpPrompts.length, 1);
      assert.ok(releasePrompt);

      // Release background ACP turn and confirm clean completion
      (releasePrompt as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      const afterSnap = mgr.getCachedSnapshot('sess-unloaded-1');
      assert.ok(afterSnap);
      assert.equal(afterSnap.isRunning, false);
      assert.equal(afterSnap.lastError, null);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R8-01/02/03/04/06: AttachmentStore ENOENT recovery & ext fallback, HTTP control endpoints, preferredConfig, cursorExpired, desktop reload broadcast, and multi-brainRoot hydration', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r8-'));
  const uploadDir = path.join(tmpDir, 'uploads');
  const attachments = new AttachmentStore(uploadDir);
  try {
    // 1. R8-02: Missing/octet-stream MIME falls back for safe raster image extensions (never SVG),
    //    and survives external deletion of the temp upload directory without sticky ENOENT.
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const savedNoMimePng = await attachments.saveBuffer(pngBytes, 'photo.JPG', 'application/octet-stream');
    assert.equal(savedNoMimePng.kind, 'image');
    assert.equal(savedNoMimePng.mimeType, 'image/jpeg');

    const savedSvg = await attachments.saveBuffer(Buffer.from('<svg></svg>', 'utf8'), 'x.svg', 'application/octet-stream');
    assert.equal(savedSvg.kind, 'file'); // Never promoted to inline image!

    // Simulate OS tmpdir cleanup removing uploadDir completely (both async & sync paths recover)
    await fs.rm(uploadDir, { recursive: true, force: true });
    const recovered = await attachments.saveBuffer(pngBytes, 'after-clean.png', '');
    assert.equal(recovered.kind, 'image');
    assert.equal(recovered.mimeType, 'image/png');
    assert.ok((await attachments.readBuffer(recovered.attachmentId))?.equals(pngBytes));

    await fs.rm(uploadDir, { recursive: true, force: true });
    const recoveredSync = attachments.saveBufferSync(pngBytes, 'after-clean-sync.webp', '');
    assert.equal(recoveredSync.kind, 'image');
    assert.equal(recoveredSync.mimeType, 'image/webp');
    assert.ok((await attachments.readBuffer(recoveredSync.attachmentId))?.equals(pngBytes));

    // 2. R8-01/03/04: preferredConfig on auto-load, reloaded flag, deterministic replay IDs,
    //    cursorExpired on unknown cursor, desktop subscriber limit preservation, & HTTP cancel/permission/elicitation
    const appliedConfigs: Array<{ configId: string; value: string }> = [];
    const cancelledSessions: string[] = [];
    let promptCount = 0;

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') {
          cancelledSessions.push(String(params.sessionId));
        }
      },
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [{ sessionId: 'sess-r8-1', cwd: tmpDir, title: 'R8 Session' }],
          };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Emit 6 short alternating messages so mobile ('auto', 2-10 msgs) vs desktop ('auto-desktop', 4-16 msgs) behave cleanly
          for (let i = 0; i < 6; i++) {
            const roleUpdate = i % 2 === 0 ? 'user_message_chunk' : 'agent_message_chunk';
            fakeAcp.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: roleUpdate, content: { type: 'text', text: `msg-${i} ` + 'x'.repeat(500) } },
              },
            });
          }
          return {
            sessionId: sid,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                currentValue: 'default-model',
                options: [
                  { value: 'default-model', name: 'Default' },
                  { value: 'custom-pro', name: 'Custom Pro' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Thought',
                currentValue: 'medium',
                options: [
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          };
        }
        if (method === 'session/set_config_option') {
          appliedConfigs.push({ configId: String(params.configId), value: String(params.value) });
          return {};
        }
        if (method === 'session/prompt') {
          promptCount += 1;
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    const auth = new AuthService('r8-regression-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: '/nonexistent' } as unknown as ServerConfig,
        auth,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: fakeWorkspaces as unknown as WorkspaceService,
        sessions: mgr,
        attachments,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      Authorization: 'Bearer r8-regression-token-123456',
      'Content-Type': 'application/json',
    };

    try {
      // 2a. Auto-load via POST /prompt restores preferredConfig and returns reloaded: true
      const firstPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: 'hello after restart',
          cwd: tmpDir,
          preferredConfig: { model: 'custom-pro', thoughtLevel: 'high' },
        }),
      });
      assert.equal(firstPromptRes.status, 202);
      const firstAck = (await firstPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(firstAck.ok, true);
      assert.equal(firstAck.reloaded, true);
      assert.deepEqual(appliedConfigs, [
        { configId: 'model', value: 'custom-pro' },
        { configId: 'thought_level', value: 'high' },
      ]);

      // Subsequent prompt on already-loaded session returns reloaded: false
      const secondPromptRes = await fetch(`${base}/api/sessions/sess-r8-1/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: 'follow up' }),
      });
      assert.equal(secondPromptRes.status, 202);
      const secondAck = (await secondPromptRes.json()) as { ok: boolean; reloaded: boolean };
      assert.equal(secondAck.reloaded, false);
      assert.equal(promptCount, 2);

      // 2b. Deterministic replay IDs & cursorExpired on unknown cursor
      const snapAll = mgr.getCachedSnapshot('sess-r8-1', 0);
      assert.ok(snapAll);
      assert.equal(snapAll.messages[0].id, 'msg_r_sess-r8-_0');
      const stalePage = await mgr.getMessagesBefore('sess-r8-1', 'msg_nonexistent_old_cursor', 10, tmpDir);
      assert.equal(stalePage.cursorExpired, true);
      assert.equal(stalePage.hasMoreMessages, true);
      const topPage = await mgr.getMessagesBefore('sess-r8-1', 'msg_r_sess-r8-_0', 10, tmpDir);
      assert.equal(topPage.cursorExpired, undefined);
      assert.equal(topPage.hasMoreMessages, false);

      // 2c. Reload broadcast respects subscriber's stored 'auto-desktop' limit instead of truncating to mobile 'auto'
      const receivedSnapshots: number[] = [];
      const fakeDesktopWs = {
        readyState: 1,
        OPEN: 1,
        send(raw: string) {
          const parsed = JSON.parse(raw) as { type: string; snapshot?: { messages: unknown[] } };
          if (parsed.type === 'session_snapshot' && parsed.snapshot) {
            receivedSnapshots.push(parsed.snapshot.messages.length);
          }
        },
      };
      await mgr.subscribe(fakeDesktopWs as never, 'sess-r8-1', true, undefined, 'auto-desktop');
      await mgr.loadOrGetSession('sess-r8-1', tmpDir, true, undefined, 'auto-desktop');
      assert.equal(receivedSnapshots.length, 1);
      assert.ok(receivedSnapshots[0] >= 4, `Expected desktop broadcast >= 4 messages, got ${receivedSnapshots[0]}`);

      // 2d. HTTP control endpoints: cancel, permission response, elicitation response
      const cancelRes = await fetch(`${base}/api/sessions/sess-r8-1/cancel`, { method: 'POST', headers });
      assert.equal(cancelRes.status, 200);
      assert.deepEqual(cancelledSessions, ['sess-r8-1']);

      let permOutcome: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: 77,
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-r8-1',
          toolCall: { toolCallId: 'tc-r8', kind: 'execute', title: 'git push' },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
        respond: (r: unknown) => {
          permOutcome = r;
        },
        reject: () => {},
      });
      const pendingPermId = mgr.getAllPendingInteractions().permissions[0]?.requestId;
      assert.ok(pendingPermId);
      const permRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/${encodeURIComponent(pendingPermId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected', optionId: 'allow_once' }),
      });
      assert.equal(permRes.status, 200);
      assert.deepEqual(permOutcome, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

      let elicitReply: unknown = null;
      fakeAcp.emit('serverRequest', {
        id: '88',
        method: 'elicitation/create',
        params: {
          sessionId: 'sess-r8-1',
          mode: 'form',
          message: 'Choose option',
          requestedSchema: { type: 'object', properties: { q1: { type: 'string' } } },
        },
        respond: (r: unknown) => {
          elicitReply = r;
        },
        reject: () => {},
      });
      const pendingElicitId = mgr.getAllPendingInteractions().elicitations[0]?.requestId;
      assert.ok(pendingElicitId);
      const elicitRes = await fetch(`${base}/api/sessions/sess-r8-1/elicitations/${encodeURIComponent(pendingElicitId)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'accept', content: { q1: 'yes' } }),
      });
      assert.equal(elicitRes.status, 200);
      assert.deepEqual(elicitReply, { action: 'accept', content: { q1: 'yes' } });

      // 2e. Unmatched /api/* route returns clean JSON 404 (never raw Express HTML), and selected permission requires optionId
      const badPermRes = await fetch(`${base}/api/sessions/sess-r8-1/permissions/perm-missing-opt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ outcome: 'selected' }),
      });
      assert.equal(badPermRes.status, 400);
      assert.equal(
        parseClientWsMessage(
          JSON.stringify({ type: 'permission_response', sessionId: 's1', requestId: 'r1', outcome: 'selected' })
        ).ok,
        false
      );

      const unknownApiRes = await fetch(`${base}/api/does-not-exist`, { method: 'POST', headers });
      assert.equal(unknownApiRes.status, 404);
      assert.match(unknownApiRes.headers.get('content-type') || '', /application\/json/i);
      const unknownJson = (await unknownApiRes.json()) as { error: string };
      assert.match(unknownJson.error, /API endpoint not found/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 3. R8-06: Multi-brainRoot fallback (continue instead of early return) & duplicate short prompt disambiguation
    const brainRoot1 = path.join(tmpDir, 'brain-empty');
    const brainRoot2 = path.join(tmpDir, 'brain-real');
    const dupSid = '11111111-2222-3333-4444-555555555555';
    await fs.mkdir(path.join(brainRoot1, dupSid, '.user_uploaded'), { recursive: true }); // Exists but has no transcript!
    const realUploadDir = path.join(brainRoot2, dupSid, '.user_uploaded');
    const realLogsDir = path.join(brainRoot2, dupSid, '.system_generated', 'logs');
    await fs.mkdir(realUploadDir, { recursive: true });
    await fs.mkdir(realLogsDir, { recursive: true });
    const img2 = path.join(realUploadDir, 'second_turn.png');
    await fs.writeFile(img2, pngBytes);

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n看下这个\n</USER_REQUEST>' }),
      JSON.stringify({
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n看下这个\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${img2.replace(/\\/g, '/')}\n</ADDITIONAL_METADATA>`,
      }),
    ].join('\n');
    await fs.writeFile(path.join(realLogsDir, 'transcript_full.jsonl'), `${lines}\n`, 'utf8');

    const dupAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的1' } } },
          });
          dupAcp.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看下这个' } } },
          });
          return { sessionId: sid, configOptions: [] };
        }
        return {};
      },
    });
    const dupStore = new AttachmentStore(path.join(tmpDir, 'dup-uploads'));
    const dupMgr = new SessionManager(dupAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments: dupStore,
      brainRoots: [brainRoot1, brainRoot2],
    });
    const dupSnap = await dupMgr.loadOrGetSession(dupSid, tmpDir, false, undefined, 0);
    const userMsgs = dupSnap.messages.filter((m) => m.role === 'user');
    assert.equal(userMsgs.length, 2);
    assert.equal(userMsgs[0].blocks.filter((b) => b.kind === 'image').length, 0);
    assert.equal(userMsgs[1].blocks.filter((b) => b.kind === 'image').length, 1);
    dupStore.dispose();
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-02: SessionManager enforces current workspace trust on cached reads/subscriptions/mutations and rejects spoofed cold cwd', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0102-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  await fs.mkdir(wsA, { recursive: true });
  await fs.mkdir(wsB, { recursive: true });

  try {
    let trustedDirs = [wsA, wsB];
    const norm = (p: string) => normalizeWorkspacePath(p);
    const fakeWorkspaces = {
      listTrusted: () =>
        trustedDirs.map((p, i) => ({
          id: `w-${i}`,
          name: path.basename(p),
          path: p,
          normalizedPath: norm(p),
          exists: true,
          source: 'env' as const,
        })),
      assertTrusted: (raw: string) => {
        const found = fakeWorkspaces.listTrusted().find((w) => w.normalizedPath === norm(raw));
        if (!found) {
          throw new Error(`Workspace is not in trustedWorkspaces allowlist: ${raw}`);
        }
        return found;
      },
    };

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 'sess-a', cwd: wsA, title: 'A' },
              { sessionId: 'sess-untrusted', cwd: wsB, title: 'B' },
            ],
          };
        }
        if (method === 'session/new') {
          return { sessionId: 'sess-a', configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        if (method === 'session/load') {
          return { sessionId: String(params.sessionId), configOptions: [], modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } };
        }
        return {};
      },
    });

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, { initialMetaWaitMs: 0 });
    await mgr.createSession(wsA);

    const sentFrames: string[] = [];
    const fakeSocket = {
      readyState: 1,
      OPEN: 1,
      send: (data: string) => sentFrames.push(data),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-a');
    assert.equal(sentFrames.length, 1);

    // Revoke wsA & wsB (keep only wsA for cold spoof check first, then revoke wsA!)
    trustedDirs = [wsA];
    // Cold load of sess-untrusted (belongs to wsB in ACP session/list) with spoofed trusted cwd=wsA MUST fail!
    await assert.rejects(() => mgr.loadOrGetSession('sess-untrusted', wsA), /workspace mismatch/i);

    // Now revoke wsA too: cached sess-a reads, subscriptions, and prompts MUST all fail & detach subscriber!
    trustedDirs = [];
    await assert.rejects(() => mgr.loadOrGetSession('sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.subscribe(fakeSocket, 'sess-a'), /not in trustedWorkspaces/);
    await assert.rejects(() => mgr.acceptAndStartPrompt('sess-a', 'hello'), /not in trustedWorkspaces/);
    assert.equal(mgr.getCachedSnapshot('sess-a'), null);
    assert.ok(sentFrames.some((f) => f.includes('no longer in trustedWorkspaces')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-06, R01-08 & R01-10: Prompt idempotency deduplicates retries, stateVersion increments monotonically, and missing attachments fail atomically', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0106-'));
  const attachments = new AttachmentStore();
  try {
    let promptCalls = 0;
    let releasePrompt: (() => void) | null = null;
    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-idem', configOptions: [] };
        if (method === 'session/prompt') {
          promptCalls += 1;
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      attachments,
    });
    await mgr.createSession(tmpDir);

    // R01-10: One valid attachment + one missing attachment MUST fail atomically (zero ACP prompt calls)
    const validAtt = await attachments.saveBuffer(Buffer.from('hello world'), 'note.txt', 'text/plain');
    await assert.rejects(
      () => mgr.acceptAndStartPrompt('sess-idem', 'with files', [], [validAtt.attachmentId, 'att_missing_12345']),
      /以下附件已失效或无法读取/
    );
    assert.equal(promptCalls, 0);

    // R01-06 & R01-08: Same clientMessageId returns identical message.id & stateVersion without invoking ACP twice
    const ack1 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    const ack2 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [validAtt.attachmentId], tmpDir, undefined, 'cm_retry_key_001');
    assert.equal(promptCalls, 1);
    assert.equal(ack2.message.id, ack1.message.id);
    assert.equal(ack2.stateVersion, ack1.stateVersion);
    assert.equal(ack1.stateVersion, 1);

    // Finish first turn -> stateVersion advances to 2; new clientMessageId launches second prompt at stateVersion 3
    (releasePrompt as unknown as () => void)();
    await ack1.completion;
    assert.equal(mgr.getCachedSnapshot('sess-idem')?.stateVersion, 2);

    const ack3 = await mgr.acceptAndStartPrompt('sess-idem', 'run deploy', [], [], tmpDir, undefined, 'cm_retry_key_002');
    assert.equal(promptCalls, 2);
    assert.notEqual(ack3.message.id, ack1.message.id);
    assert.equal(ack3.stateVersion, 3);
    (releasePrompt as unknown as () => void)();
    await ack3.completion;
  } finally {
    attachments.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-07, R01-09 & R01-11: Manual sync clears ACP registration on close, async subscribe respects unsubscribe, and idle eviction closes ACP sessions', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0107-'));
  try {
    let failNextLoad = false;
    let loadCalls = 0;
    const closedIds: string[] = [];
    let delayLoadResolve: (() => void) | null = null;
    let delayLoadSessionId = '';

    const fakeAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/list') {
          return {
            sessions: [
              { sessionId: 's-active', cwd: tmpDir, title: 'Active' },
              { sessionId: 's-sync', cwd: tmpDir, title: 'Sync' },
              { sessionId: 's-sub-race', cwd: tmpDir, title: 'Race' },
              { sessionId: 's-evict-1', cwd: tmpDir, title: 'E1' },
              { sessionId: 's-evict-2', cwd: tmpDir, title: 'E2' },
              { sessionId: 's-evict-3', cwd: tmpDir, title: 'E3' },
            ],
          };
        }
        if (method === 'session/close') {
          closedIds.push(String(params.sessionId));
          return {};
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (delayLoadSessionId && params.sessionId === delayLoadSessionId) {
            await new Promise<void>((resolve) => {
              delayLoadResolve = resolve;
            });
          }
          if (failNextLoad) {
            failNextLoad = false;
            throw new Error('simulated reload failure');
          }
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        if (method === 'session/prompt') {
          if (params.sessionId === 's-active') {
            return new Promise(() => {}); // Keep s-active running so reload takes session/close path instead of recycle
          }
          return {};
        }
        return {};
      },
    });
    const norm = normalizeWorkspacePath(tmpDir);
    const fakeWorkspaces = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(fakeAcp as never, fakeWorkspaces as never, {
      initialMetaWaitMs: 0,
      maxIdleSessions: 2,
    });

    // R01-07: Load s-active (keep running) and s-sync, then forceReload s-sync where close succeeds & load fails
    await mgr.loadOrGetSession('s-active', tmpDir);
    await mgr.acceptAndStartPrompt('s-active', 'stay busy');
    await mgr.loadOrGetSession('s-sync', tmpDir);
    const loadsBeforeSync = loadCalls;
    failNextLoad = true;
    await assert.rejects(() => mgr.loadOrGetSession('s-sync', tmpDir, true), /simulated reload failure/);
    assert.ok(closedIds.includes('s-sync'));
    assert.equal(loadCalls, loadsBeforeSync + 1);

    // Next prompt on s-sync MUST re-mount via session/load because loadedInCurrentAcp was cleared on close!
    await mgr.sendPrompt('s-sync', 'after failed reload');
    assert.equal(loadCalls, loadsBeforeSync + 2);

    // R01-09: Unsubscribing while async subscribe is awaiting session/load MUST suppress snapshot & subscription
    const raceFrames: string[] = [];
    const raceSocket = {
      readyState: 1,
      OPEN: 1,
      send: (d: string) => raceFrames.push(d),
      on: () => {},
    } as unknown as WebSocket;
    mgr.registerSocket(raceSocket);
    delayLoadSessionId = 's-sub-race';
    const subPromise = mgr.subscribe(raceSocket, 's-sub-race');
    await new Promise((r) => setTimeout(r, 15));
    mgr.unsubscribe(raceSocket, 's-sub-race');
    delayLoadSessionId = '';
    assert.ok(delayLoadResolve);
    (delayLoadResolve as unknown as () => void)();
    await subPromise;
    assert.equal(raceFrames.length, 0);

    // R01-11: Exceeding maxIdleSessions=2 evicts idle session AND invokes ACP session/close
    closedIds.length = 0;
    await mgr.loadOrGetSession('s-evict-1', tmpDir);
    await mgr.loadOrGetSession('s-evict-2', tmpDir);
    await mgr.loadOrGetSession('s-evict-3', tmpDir);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(closedIds.length >= 1, `Expected evicted idle sessions to call ACP session/close, got ${closedIds.join(',')}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R01-12 & R01-13: CliBridge drains/blocks subprocesses during CLI maintenance and separates Credits cache from passive usage refreshes', async () => {
  const cfg = {
    agyBin: 'agy',
    agySettingsPath: '/nonexistent',
    quotaCacheTtlMs: 300_000,
    childEnv: process.env,
    proxySummary: 'none',
  } as unknown as ServerConfig;
  const cli = new CliBridge(cfg);

  // R01-13: Passive refresh (includeCredits=false) populates quota only; immediate explicit getUsage(true, true)
  // reuses quota (no second /usage call) AND fetches /credits!
  const cmdCalls: string[] = [];
  (cli as unknown as { executeInfoCommand: (cmd: string) => Promise<unknown> }).executeInfoCommand = async (cmd: string) => {
    cmdCalls.push(cmd);
    if (cmd === 'usage') {
      return {
        command: 'usage',
        status: 'SUCCESS',
        response: 'ok',
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [{ id: 'gemini-5h', name: '5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }],
            },
          ],
        },
      };
    }
    if (cmd === 'credits') {
      return {
        command: 'credits',
        status: 'SUCCESS',
        response: 'ok',
        data: { remaining_credits: 1250 },
      };
    }
    return { command: cmd, status: 'SUCCESS', response: 'ok' };
  };

  const passive = await cli.refreshUsageIfStale();
  assert.ok(passive);
  assert.equal(passive.credits, undefined);
  assert.deepEqual(cmdCalls, ['usage']);

  const explicit = await cli.getUsage(true, true);
  assert.deepEqual(cmdCalls, ['usage', 'credits']);
  assert.equal(explicit.credits?.remaining, 1250);
  assert.equal(explicit.gemini5h?.remainingPercent, 90);

  // R01-12: Maintenance block rejects new execAgy calls and waitForIdle waits for in-flight CLI query
  let resolveSlowSize: ((v: string) => void) | null = null;
  (cli as unknown as { fetchConversationSizesRaw: () => Promise<string> }).fetchConversationSizesRaw = () =>
    new Promise<string>((resolve) => {
      resolveSlowSize = resolve;
    });
  const slowQuery = cli.getConversationSizes(true);
  cli.setMaintenanceBlocked(true);
  assert.equal(await cli.waitForIdle(30), false);
  (resolveSlowSize as unknown as (v: string) => void)('');
  await slowQuery;
  assert.equal(await cli.waitForIdle(200), true);
  cli.setMaintenanceBlocked(false);
});

test('R08-02 & R08-03: Trust revocation isolates background streams/ACP requests while allowing cancelTurn; AuthService handles corrupted/unwritable epoch safely', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0802-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  const settingsPath = path.join(tmpDir, 'settings.json');

  try {
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        trustedWorkspaces: [wsA, wsB],
        permissions: { allow: ['write_file(*)'] },
      }),
      'utf8'
    );

    const wsService = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsB,
    } as unknown as ServerConfig);

    const acpEmitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const cancelCalls: string[] = [];
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-r0802', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return {};
        }
        return {};
      },
      async notify(method: string, params: Record<string, unknown>) {
        if (method === 'session/cancel') cancelCalls.push(String(params.sessionId || ''));
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, wsService, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: true,
    });
    await mgr.createSession(wsA);

    const wsMsgs: Array<Record<string, unknown>> = [];
    const fakeSocket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        wsMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(fakeSocket);
    await mgr.subscribe(fakeSocket, 'sess-r0802', true);

    const started = await mgr.acceptAndStartPrompt('sess-r0802', 'run something');
    wsMsgs.length = 0;

    // Revoke workspace trust WHILE the turn is actively running!
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ trustedWorkspaces: [wsB], permissions: { allow: ['write_file(*)'] } }),
      'utf8'
    );

    // 1. Streaming session/update MUST NOT leak delta to old subscriber; subscriber must be detached with error
    acpEmitter.emit('notification', {
      method: 'session/update',
      params: {
        sessionId: 'sess-r0802',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'secret-delta' } },
      },
    });
    assert.ok(!wsMsgs.some((m) => m.type === 'session_delta'));
    assert.ok(wsMsgs.some((m) => m.type === 'error'));
    wsMsgs.length = 0;

    // 2. ACP permission request MUST be cancelled immediately (NEVER auto-allowed via CLI rules or broadcast!)
    let permResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 91,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-r0802',
        toolCall: { toolCallId: 'tc-1', name: 'write_file', title: 'Write secret' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
      respond: (v: unknown) => {
        permResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(permResp, { outcome: { outcome: 'cancelled' } });
    assert.ok(!wsMsgs.some((m) => m.type === 'permission_requested'));

    // 3. ACP elicitation/create MUST also be cancelled immediately without broadcasting
    let elicitResp: unknown = null;
    acpEmitter.emit('serverRequest', {
      id: 92,
      method: 'elicitation/create',
      params: { sessionId: 'sess-r0802', message: 'Confirm?' },
      respond: (v: unknown) => {
        elicitResp = v;
      },
      reject: () => {},
    });
    assert.deepEqual(elicitResp, { action: 'cancel' });
    assert.ok(!wsMsgs.some((m) => m.type === 'elicitation_requested'));

    // 4. cancelTurn MUST still succeed after revocation so users can safely stop the in-flight turn
    await mgr.cancelTurn('sess-r0802');
    assert.deepEqual(cancelCalls, ['sess-r0802']);
    (resolvePrompt as (() => void) | null)?.();
    await started.completion;

    // R08-03a + R09-01: Corrupted epoch file rotates signing key AND advances sessionEpoch high-water mark
    // so a subsequent logout + second restart can NEVER wrap back to epoch=2 and revive previously revoked cookies!
    const token = 'r0803-super-secret-token-1234';
    const epochFile = path.join(tmpDir, '.agy-webui.epoch');
    const auth1 = new AuthService(token, 'loopback', { epochFile });
    const oldEpoch1Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch1Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 2
    const oldEpoch2Cookie = auth1.createSessionCookieValue();
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), true);
    assert.equal(auth1.revokeAllSessions().persisted, true); // epoch -> 3 (revokes epoch=2 cookie)
    assert.equal(auth1.verifySessionCookieValue(oldEpoch2Cookie), false);

    // Corrupt epoch file and restart #1
    await fs.writeFile(epochFile, 'not-a-valid-epoch!!!\n', 'utf8');
    const auth2 = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2.verifySessionCookieValue(oldEpoch2Cookie), false);
    const freshCookie = auth2.createSessionCookieValue();
    assert.equal(auth2.verifySessionCookieValue(freshCookie), true);

    // Perform a normal logout on restart #1 (writes recovered high-water epoch to disk), then restart #2
    assert.equal(auth2.revokeAllSessions().persisted, true);
    const auth2AfterSecondRestart = new AuthService(token, 'loopback', { epochFile });
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch1Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(oldEpoch2Cookie), false);
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(freshCookie), false);
    const postRecoveryCookie = auth2AfterSecondRestart.createSessionCookieValue();
    assert.equal(auth2AfterSecondRestart.verifySessionCookieValue(postRecoveryCookie), true);

    // R08-03b: Unwritable epochFile (directory path) returns persisted: false, rotates in-process key, and /api/auth/logout (scope:'all') returns 500
    const badEpochDir = path.join(tmpDir, 'epoch-is-a-dir');
    await fs.mkdir(badEpochDir, { recursive: true });
    const auth3 = new AuthService(token, 'loopback', { epochFile: badEpochDir });
    const cookie3 = auth3.createSessionCookieValue();
    assert.equal(auth3.verifySessionCookieValue(cookie3), true);

    let wsDisconnected = 0;
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { projectRoot: tmpDir, trustProxy: 'loopback' } as unknown as ServerConfig,
        auth: auth3,
        acp: fakeAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: wsService,
        sessions: mgr,
        disconnectAllSockets: () => {
          wsDisconnected += 1;
        },
      })
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = srv.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;
      const res = await fetch(`${base}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `agy_webui_session=${cookie3}`, Origin: base },
        body: JSON.stringify({ scope: 'all' }),
      });
      assert.equal(res.status, 500);
      const body = (await res.json()) as { ok?: boolean; persisted?: boolean; error?: string };
      assert.equal(body.persisted, false);
      assert.match(body.error || '', /持久化/);
      assert.equal(wsDisconnected, 1);
      // In-process signing key rotated immediately even when disk persistence failed
      assert.equal(auth3.verifySessionCookieValue(cookie3), false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-05, R08-06, R08-07 & R08-08: Long-running prompt idempotency, draft createSession idempotency, bootId stateVersion tracking, and cold-load barrier', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0805-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    const acpEmitter = new EventEmitter();
    let newCalls = 0;
    let loadCalls = 0;
    let promptCalls = 0;
    let resolveColdLoad: (() => void) | null = null;
    let resolveLongPrompt: (() => void) | null = null;
    const callOrder: string[] = [];

    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string, params: Record<string, unknown>) {
        callOrder.push(method);
        if (method === 'session/list') {
          return { sessions: [{ sessionId: 'sess-cold', cwd: tmpDir, title: 'Cold History' }] };
        }
        if (method === 'session/new') {
          newCalls += 1;
          return { sessionId: `sess-new-${newCalls}`, configOptions: [], modes: null };
        }
        if (method === 'session/load') {
          loadCalls += 1;
          if (params.sessionId === 'sess-cold') {
            await new Promise<void>((r) => {
              resolveColdLoad = r;
            });
          }
          return { sessionId: params.sessionId, configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          promptCalls += 1;
          if (params.sessionId === 'sess-new-1' && promptCalls === 1) {
            await new Promise<void>((r) => {
              resolveLongPrompt = r;
            });
          }
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
    });

    // R08-06: Draft createSession idempotency (concurrent + post-completion retry only calls session/new ONCE)
    const [c1, c2] = await Promise.all([
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
      mgr.createSession(tmpDir, undefined, 'draft_req_0001'),
    ]);
    const c3 = await mgr.createSession(tmpDir, undefined, 'draft_req_0001');
    assert.equal(newCalls, 1);
    assert.equal(c1.sessionId, 'sess-new-1');
    assert.equal(c2.sessionId, 'sess-new-1');
    assert.equal(c3.sessionId, 'sess-new-1');

    // R08-05: Long-running active prompt stays protected past 15-min window until turn completes
    const p1 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    clockOffsetMs += 20 * 60 * 1000; // +20 min while turn is STILL running
    const p2 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p2.message.id, p1.message.id);

    (resolveLongPrompt as (() => void) | null)?.();
    await p1.completion;

    // Still deduplicated within 15 min AFTER completion, then expires cleanly after 16 min
    clockOffsetMs += 10 * 60 * 1000;
    const p3 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    assert.equal(promptCalls, 1);
    assert.equal(p3.message.id, p1.message.id);

    clockOffsetMs += 16 * 60 * 1000;
    const p4 = await mgr.acceptAndStartPrompt('sess-new-1', 'long task', [], [], tmpDir, undefined, 'long_turn_0001');
    await p4.completion;
    assert.equal(promptCalls, 2);
    assert.notEqual(p4.message.id, p1.message.id);

    // R08-08: Cold session load barrier prevents duplicate session/load when prompt & subscribe arrive mid-replay
    callOrder.length = 0;
    const coldLoadPromise = mgr.loadOrGetSession('sess-cold', tmpDir);
    // Wait until session/load is actually in-flight
    for (let i = 0; i < 40 && !resolveColdLoad; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(resolveColdLoad, 'cold session/load should be pending');

    const subMsgs: Array<Record<string, unknown>> = [];
    const subWs = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send(raw: string) {
        subMsgs.push(JSON.parse(raw) as Record<string, unknown>);
      },
    }) as unknown as WebSocket;
    mgr.registerSocket(subWs);

    const subPromise = mgr.subscribe(subWs, 'sess-cold', false);
    const promptDuringLoadPromise = mgr.acceptAndStartPrompt('sess-cold', 'after replay', [], [], tmpDir);

    // Release the single in-flight session/load
    (resolveColdLoad as (() => void))();
    await coldLoadPromise;
    await subPromise;
    const promptAck = await promptDuringLoadPromise;
    await promptAck.completion;

    assert.equal(loadCalls, 1);
    assert.deepEqual(
      callOrder.filter((m) => m === 'session/load' || m === 'session/prompt'),
      ['session/load', 'session/prompt']
    );
    assert.ok(subMsgs.some((m) => m.type === 'session_snapshot'));

    // R08-07: bootId-scoped stateVersion tracker ignores stale same-boot reloaded ACKs but resets on server restart
    const tracker = new SessionStateVersionTracker();
    tracker.syncBootId('boot-1');
    assert.equal(tracker.shouldApplyDelta('sess-1', 2), true);
    // Late/retried reloaded ACK with older version in SAME bootId must NOT regress running state
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-1'), false);
    assert.equal(tracker.getVersion('sess-1'), 2);
    // Server restarted with NEW bootId (via authoritative WS/status handshake) -> generation resets cleanly so version 1 applies
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-2'), false);
    assert.equal(tracker.syncBootId('boot-2'), true);
    assert.equal(tracker.shouldApplyPromptAck('sess-1', 1, 'boot-2'), true);
    assert.equal(tracker.getVersion('sess-1'), 1);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R08-09 & R08-10: AttachmentStore pins active turn disk-path files with 507 budget guard; CliBridge cold/warm Credits share 15s error backoff', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r0809-'));
  const origDateNow = Date.now;
  let clockOffsetMs = 0;

  try {
    Date.now = () => origDateNow() + clockOffsetMs;

    // R08-09: Pin disk-path attachments during active turn & enforce 507 when pinned budget is full
    const store = new AttachmentStore(path.join(tmpDir, 'uploads'), { maxItems: 3, maxBytes: 1000 });
    const pinnedAtt = await store.saveBuffer(Buffer.alloc(300, 0x00), 'archive.bin', 'application/octet-stream');

    const acpEmitter = new EventEmitter();
    let resolveTurn: (() => void) | null = null;
    const fakeAcp = Object.assign(acpEmitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: 'sess-pin', configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolveTurn = r;
          });
          return {};
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const fakeWorkspaces = {
      listTrusted: () => [{ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }],
      assertTrusted: () => ({ id: 'w1', name: 'w1', path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir), exists: true, source: 'settings' }),
    };

    const mgr = new SessionManager(fakeAcp as unknown as AcpClient, fakeWorkspaces as unknown as WorkspaceService, {
      initialMetaWaitMs: 0,
      attachments: store,
    });
    await mgr.createSession(tmpDir);

    const turn = await mgr.acceptAndStartPrompt('sess-pin', 'analyze binary', [], [pinnedAtt.attachmentId], tmpDir);
    assert.equal(store.isPinned(pinnedAtt.attachmentId), true);

    // Flood store with 5 additional unpinned 300B files (exceeds both maxItems=3 and maxBytes=1000)
    for (let i = 0; i < 5; i++) {
      await store.saveBuffer(Buffer.alloc(300, i + 1), `flood-${i}.bin`, 'application/octet-stream');
    }
    // Pinned attachment MUST survive LRU eviction and remain readable on disk!
    assert.ok(store.get(pinnedAtt.attachmentId));
    assert.equal((await store.readBuffer(pinnedAtt.attachmentId))?.length, 300);

    // Uploading 800B while 300B is pinned (300 + 800 > 1000) MUST fail with HTTP 507 before writing!
    await assert.rejects(
      () => store.saveBuffer(Buffer.alloc(800, 0xaa), 'too-large-for-remaining.bin', 'application/octet-stream'),
      (err: unknown) => err instanceof AttachmentError && err.statusCode === 507
    );

    // Finish turn -> attachment unpinned -> 800B upload now succeeds!
    (resolveTurn as (() => void) | null)?.();
    await turn.completion;
    assert.equal(store.isPinned(pinnedAtt.attachmentId), false);
    const afterRelease = await store.saveBuffer(Buffer.alloc(800, 0xbb), 'now-fits.bin', 'application/octet-stream');
    assert.equal(afterRelease.size, 800);
    store.dispose();

    // R08-10: Cold cache /usage success + /credits failure uses 15s error backoff (NOT 5-min normal TTL)
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: '/nonexistent',
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);

    let usageCalls = 0;
    let creditsCalls = 0;
    (
      cli as unknown as {
        runInfoCommand: (cmd: string, force?: boolean) => Promise<{ command: string; status: string; response: string; data?: unknown; error?: string }>;
      }
    ).runInfoCommand = async (cmd: string) => {
      if (cmd === 'usage') {
        usageCalls += 1;
        return {
          command: 'usage',
          status: 'SUCCESS',
          response: 'ok',
          data: {
            groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', name: 'Gemini 5H', window: '5h', remaining_fraction: 0.9, reset_time: '' }] }],
          },
        };
      }
      if (cmd === 'credits') {
        creditsCalls += 1;
        if (creditsCalls === 1) {
          return { command: 'credits', status: 'ERROR', response: '', error: 'temporary credits 503' };
        }
        return { command: 'credits', status: 'SUCCESS', response: 'ok', data: { remaining_credits: 420 } };
      }
      return { command: cmd, status: 'ERROR', response: '', error: 'unexpected' };
    };

    // Cold fetch: /usage succeeds, /credits fails transiently -> surfaces creditsError and backs off 15s
    const u1 = await cli.getUsage(false, true);
    assert.equal(usageCalls, 1);
    assert.equal(creditsCalls, 1);
    assert.equal(u1.credits, undefined);
    assert.match(u1.creditsError || '', /temporary credits 503/);

    // Within 15s error backoff -> does NOT hammer /credits
    clockOffsetMs += 5_000;
    const u2 = await cli.getUsage(true, true);
    assert.equal(creditsCalls, 1);
    assert.equal(u2.credits, undefined);
    assert.match(u2.creditsError || '', /temporary credits 503/);

    // After 16s -> error backoff expired -> retries /credits and recovers balance + clears creditsError!
    clockOffsetMs += 11_000;
    const u3 = await cli.getUsage(true, true);
    assert.equal(usageCalls, 1); // /usage still within 60s cooldown
    assert.equal(creditsCalls, 2);
    assert.equal(u3.credits?.remaining, 420);
    assert.equal(u3.creditsError, undefined);
  } finally {
    Date.now = origDateNow;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R09-02: AcpClient.stopForMaintenance awaits escalated tree kill and throws when child exit cannot be confirmed', async () => {
  const { EventEmitter } = await import('node:events');

  const makeStubChild = (pid: number, onKill: (callIdx: number, signal?: string) => void) => {
    const emitter = new EventEmitter();
    let killCount = 0;
    const child = Object.assign(emitter, {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill(signal?: string) {
        killCount += 1;
        onKill(killCount, signal);
        return true;
      },
    });
    return child;
  };

  // Case 1: Stubborn child never exits and PID stays alive -> awaits forceKillTree, escalates kill, and throws!
  const client1 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events1: string[] = [];
  const stubbornChild = makeStubChild(424242, (idx) => {
    events1.push(`kill:${idx}`);
  });
  (client1 as unknown as { proc: unknown; connected: boolean }).proc = stubbornChild;
  (client1 as unknown as { connected: boolean }).connected = true;

  let pidChecked: number | null = null;
  await assert.rejects(
    () =>
      client1.stopForMaintenance({
        graceTimeoutMs: 25,
        forceKillTimeoutMs: 40,
        forceKillTree: async (pid) => {
          events1.push(`taskkill-start:${pid}`);
          await new Promise((r) => setTimeout(r, 20));
          events1.push(`taskkill-done:${pid}`);
        },
        isPidAlive: (pid) => {
          pidChecked = pid;
          return true;
        },
      }),
    /无法确认旧 agy acp 进程已完全退出/
  );
  assert.equal(pidChecked, 424242);
  if (process.platform === 'win32') {
    assert.deepEqual(events1, ['kill:1', 'taskkill-start:424242', 'taskkill-done:424242', 'kill:2']);
  } else {
    assert.deepEqual(events1, ['kill:1', 'kill:2']);
  }

  // Case 2: Child ignores graceful kill but exits during escalated kill -> resolves cleanly!
  const client2 = new AcpClient({ agyBin: 'agy', processPerSession: false });
  const events2: string[] = [];
  const slowChild = makeStubChild(424243, (idx) => {
    events2.push(`kill:${idx}`);
    if (idx === 2) {
      slowChild.exitCode = 1;
      slowChild.emit('exit', 1, null);
    }
  });
  (client2 as unknown as { proc: unknown; connected: boolean }).proc = slowChild;
  (client2 as unknown as { connected: boolean }).connected = true;

  await client2.stopForMaintenance({
    graceTimeoutMs: 25,
    forceKillTimeoutMs: 80,
    forceKillTree: async (pid) => {
      events2.push(`taskkill:${pid}`);
    },
    isPidAlive: () => false,
  });
  if (process.platform === 'win32') {
    assert.deepEqual(events2, ['kill:1', 'taskkill:424243', 'kill:2']);
  } else {
    assert.deepEqual(events2, ['kill:1', 'kill:2']);
  }
});

test('R12-05, R12-06 & R12-07: ACP recovers after late old-child exit; Git diff disables textconv; historical image reads enforce live trust revocation with private no-store', async () => {
  const { EventEmitter } = await import('node:events');
  const execFileAsync = promisify(execFile);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r1205-'));

  try {
    // --- R12-05: Failed stopForMaintenance -> rejected resumeAfterMaintenance -> late exit -> normal ensureStarted unblocked ---
    const acp = new AcpClient({ agyBin: 'agy', processPerSession: false });
    let alive = true;
    const stubborn = Object.assign(new EventEmitter(), {
      pid: 616161,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: new EventEmitter(),
      kill() {
        return true;
      },
    });
    (acp as unknown as { proc: unknown; connected: boolean }).proc = stubborn;
    (acp as unknown as { connected: boolean }).connected = true;

    await assert.rejects(
      () =>
        acp.stopForMaintenance({
          graceTimeoutMs: 15,
          forceKillTimeoutMs: 25,
          forceKillTree: async () => {},
          isPidAlive: () => alive,
        }),
      /无法确认旧 agy acp 进程已完全退出/
    );
    // CLI update aborted -> finally calls resumeAfterMaintenance() once while child is still alive
    await assert.rejects(() => acp.resumeAfterMaintenance(), /旧 agy acp 进程尚未确认退出/);
    // Still blocked while stubborn child is alive (must NOT spawn duplicate)
    await assert.rejects(() => acp.ensureStarted(), /旧 agy acp 进程尚未确认退出/);

    // Stubborn child finally exits late!
    let spawnCalled = 0;
    (acp as unknown as { spawnAndInitialize: () => Promise<void> }).spawnAndInitialize = async () => {
      spawnCalled += 1;
    };
    alive = false;
    stubborn.exitCode = 0;
    stubborn.emit('exit', 0, null);

    // Next normal ACP request MUST now be able to start cleanly (not permanently stuck in maintenancePaused)!
    await acp.ensureStarted();
    assert.equal(spawnCalled, 1, 'ensureStarted must resume cleanly once stubborn old child exits');

    // --- R12-06: Git diff passes --no-textconv so repo-local textconv drivers cannot execute ---
    const repoDir = path.join(tmpDir, 'textconv-repo');
    const sentinelFile = path.join(tmpDir, 'textconv-ran.txt');
    const converterScript = path.join(tmpDir, 'conv.cjs');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.writeFile(
      converterScript,
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(sentinelFile)}, 'RAN'); const body = fs.readFileSync(process.argv[2], 'utf8'); console.log('CONVERTED_BY_TEXTCONV:' + body);\n`,
      'utf8'
    );
    const git = (args: string[]) => execFileAsync('git', ['-C', repoDir, ...args], { windowsHide: true });
    await git(['init']);
    await git(['config', 'user.email', 'test@example.com']);
    await git(['config', 'user.name', 'Test User']);
    await fs.writeFile(path.join(repoDir, '.gitattributes'), '*.conv diff=myconv\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'sample.conv'), 'RAW_LINE_V1\n', 'utf8');
    await git(['add', '-A']);
    await git(['commit', '-m', 'init']);
    const textconvCmd = `"${process.execPath.replace(/\\/g, '/')}" "${converterScript.replace(/\\/g, '/')}"`;
    await git(['config', 'diff.myconv.textconv', textconvCmd]);
    await fs.writeFile(path.join(repoDir, 'sample.conv'), 'RAW_LINE_V2\n', 'utf8');

    // Sanity check: unprotected `git diff` DOES trigger textconv on this repo
    const rawUnprotected = (await git(['diff'])).stdout;
    assert.ok(rawUnprotected.includes('CONVERTED_BY_TEXTCONV'), 'Sanity check: textconv driver must be active in test repo');
    assert.ok(await fs.access(sentinelFile).then(() => true).catch(() => false));
    await fs.rm(sentinelFile, { force: true });

    const wsSettingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(wsSettingsPath, JSON.stringify({ trustedWorkspaces: [repoDir] }), 'utf8');
    const wsSvc = new WorkspaceService({
      agySettingsPath: wsSettingsPath,
      extraWorkspaces: [],
      projectRoot: repoDir,
    } as unknown as ServerConfig);
    const safeDiff = await wsSvc.getGitDiff(repoDir);
    assert.ok(safeDiff.diff.includes('RAW_LINE_V2'), 'getGitDiff must return raw Git content');
    assert.ok(!safeDiff.diff.includes('CONVERTED_BY_TEXTCONV'), 'getGitDiff must NOT invoke textconv');
    assert.equal(await fs.access(sentinelFile).then(() => true).catch(() => false), false, 'textconv script must never execute');

    // --- R12-07: Historical .user_uploaded images enforce live workspace trust + revocation + private, no-store ---
    const wsDir = path.join(tmpDir, 'trusted-ws');
    const fallbackRootDir = path.join(tmpDir, 'other-project-root');
    const brainRoot = path.join(tmpDir, 'brain');
    const histSid = '11111111-2222-3333-4444-555555555555';
    const histUploadDir = path.join(brainRoot, histSid, '.user_uploaded');
    const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(fallbackRootDir, { recursive: true });
    await fs.mkdir(histUploadDir, { recursive: true });
    await fs.mkdir(histLogsDir, { recursive: true });
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const histImg = path.join(histUploadDir, 'uploaded_media_r1207.png');
    await fs.writeFile(histImg, pngBytes);
    await fs.writeFile(
      path.join(histLogsDir, 'transcript_full.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n历史截图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${histImg.replace(/\\/g, '/')}\n</ADDITIONAL_METADATA>`,
      })}\n`,
      'utf8'
    );

    const trustSettingsPath = path.join(tmpDir, 'trust-settings.json');
    await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const liveWs = new WorkspaceService({
      agySettingsPath: trustSettingsPath,
      extraWorkspaces: [],
      projectRoot: fallbackRootDir,
    } as unknown as ServerConfig);

    const histAcp = Object.assign(new EventEmitter(), {
      async recycle() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          histAcp.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: String(params.sessionId),
              update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '历史截图' } },
            },
          });
          return { sessionId: String(params.sessionId), configOptions: [] };
        }
        return {};
      },
    });
    const attStore = new AttachmentStore(path.join(tmpDir, 'att-uploads'));
    const sessMgr = new SessionManager(histAcp as never, liveWs, {
      initialMetaWaitMs: 0,
      attachments: attStore,
      brainRoots: [brainRoot],
    });
    const auth = new AuthService('r1207-strong-token-123456');
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createApiRouter({
        config: { agySettingsPath: trustSettingsPath, processPerSession: false } as unknown as ServerConfig,
        auth,
        acp: histAcp as unknown as AcpClient,
        cli: {} as unknown as CliBridge,
        workspaces: liveWs,
        sessions: sessMgr,
        attachments: attStore,
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const headers = { Authorization: 'Bearer r1207-strong-token-123456' };

    try {
      const snap = await sessMgr.loadOrGetSession(histSid, wsDir);
      const imgBlk = snap.messages[0].blocks.find((b) => b.kind === 'image');
      assert.ok(imgBlk && imgBlk.kind === 'image' && imgBlk.attachmentId);
      const attId = imgBlk.attachmentId;

      // 1. Trusted -> 200 with Cache-Control: private, no-store
      const okRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('cache-control'), 'private, no-store');

      // 2. Revoke workspace trust WITHOUT touching session endpoint -> direct attachment fetch immediately returns 403 & revokes entry!
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
      const deniedRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(deniedRes.status, 403);
      // Entry is also evicted from AttachmentStore, while original disk file stays intact!
      assert.equal(attStore.get(attId), undefined);
      assert.ok((await fs.stat(histImg)).isFile());

      // 3. Re-trust, reload, then revoke via session revocation -> attachment evicted immediately (404)
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
      await sessMgr.loadOrGetSession(histSid, wsDir, true);
      assert.ok(attStore.get(attId));
      await fs.writeFile(trustSettingsPath, JSON.stringify({ trustedWorkspaces: [] }), 'utf8');
      await assert.rejects(() => sessMgr.loadOrGetSession(histSid, wsDir), /trustedWorkspaces/i);
      assert.equal(attStore.get(attId), undefined);
      const afterRevokeRes = await fetch(`${base}/api/attachments/${attId}`, { headers });
      assert.equal(afterRevokeRes.status, 404);
      assert.ok((await fs.stat(histImg)).isFile());
    } finally {
      attStore.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R22-01: SessionManager.getMessagesBefore attaches stateVersion and bootId across normal, boundary, and cursorExpired pages', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2201-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);
    const acpEmitter = new EventEmitter();
    const acp = Object.assign(acpEmitter, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          for (let i = 0; i < 6; i++) {
            acpEmitter.emit('notification', {
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `msg-${i}` } } },
            });
            acpEmitter.emit('notification', {
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${i}` } } },
            });
          }
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });
    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      bootId: 'boot-r2201',
    });
    const snap = await mgr.loadOrGetSession('sess-r2201', wsDir, false, undefined, 4);
    assert.equal(snap.bootId, 'boot-r2201');
    assert.equal(snap.messages.length, 4);
    assert.equal(snap.hasMoreMessages, true);

    const page1 = await mgr.getMessagesBefore('sess-r2201', snap.messages[0].id, 10, wsDir);
    assert.equal(page1.bootId, 'boot-r2201');
    assert.equal(page1.stateVersion, snap.stateVersion);
    assert.equal(page1.messages.length, 8);
    assert.equal(page1.hasMoreMessages, false);

    const pageAtStart = await mgr.getMessagesBefore('sess-r2201', page1.messages[0].id, 10, wsDir);
    assert.equal(pageAtStart.bootId, 'boot-r2201');
    assert.equal(pageAtStart.stateVersion, snap.stateVersion);
    assert.equal(pageAtStart.messages.length, 0);
    assert.equal(pageAtStart.hasMoreMessages, false);

    const expired = await mgr.getMessagesBefore('sess-r2201', 'missing-cursor-id', 10, wsDir);
    assert.equal(expired.cursorExpired, true);
    assert.equal(expired.bootId, 'boot-r2201');
    assert.equal(expired.stateVersion, snap.stateVersion);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Message & tool timing: live multi-card elapsed/total, parallel wait union, steering/cancel, cache recovery, transcript backfill, and no-fake-time fallback', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-timing-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    const brainRoot = path.join(tmpDir, 'brain');
    await fs.mkdir(wsDir, { recursive: true });
    await fs.mkdir(brainRoot, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);

    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    // --- Part 1: Live multi-card turn + single tool duration + overlapping permission & elicitation wait union + restart cache recovery ---
    const liveSid = '11111111-1111-4111-8111-111111111111';
    const emitter1 = new EventEmitter();
    const promptResolvers: Array<(result?: Record<string, unknown>) => void> = [];
    const acp1 = Object.assign(emitter1, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          return { sessionId: liveSid, configOptions: [], modes: null };
        }
        if (method === 'session/prompt') {
          const res = await new Promise<Record<string, unknown> | undefined>((resolve) => promptResolvers.push(resolve));
          return res ?? { stopReason: 'end_turn' };
        }
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          // Replay the exact two turns (Turn 0 normal multi-card + tool; Turn 1 steered & cancelled mid-tool)
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Run build check' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting build...' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-build-1', name: 'run_command', title: 'npm run build', status: 'completed' } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build succeeded.' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Long task' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Actually stop' } } },
          });
          emitter1.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-2', name: 'run_command', title: 'sleep 99', status: 'cancelled' } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      async notify() {},
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store1 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr1 = new SessionManager(acp1 as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      applyCliPermissions: false,
      turnMetrics: store1,
      brainRoots: [brainRoot],
      bootId: 'boot-timing-1',
    });

    await mgr1.createSession(wsDir);
    const wsEvents: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        wsEvents.push(JSON.parse(raw) as Record<string, unknown>);
      },
      on() {},
    };
    await mgr1.subscribe(fakeWs as unknown as import('ws').WebSocket, liveSid, true);

    // Start Turn 0
    const turn0 = await mgr1.acceptAndStartPrompt(liveSid, 'Run build check');
    assert.ok(turn0.message.timestamp);
    assert.equal(turn0.message.timingSource, 'live');
    const runningSnap = mgr1.getCachedSnapshot(liveSid);
    assert.equal(runningSnap?.isRunning, true);
    assert.ok(runningSnap?.turnStartedAt);
    assert.ok(runningSnap?.serverNow);

    await new Promise((r) => setTimeout(r, 25));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting build...' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Creating tool_call freezes intermediate text card and records tool.startedAt
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-build-1', name: 'run_command', title: 'npm run build', status: 'in_progress' } },
    });

    // Overlapping permission + elicitation wait union (should NOT double count)
    let permId = '';
    let elicitId = '';
    emitter1.emit('serverRequest', {
      id: 101,
      method: 'session/request_permission',
      params: { sessionId: liveSid, toolCall: { toolCallId: 'tc-build-1', title: 'npm run build' }, options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }] },
      respond: () => {},
      reject: () => {},
    });
    await new Promise((r) => setTimeout(r, 30));
    emitter1.emit('serverRequest', {
      id: 102,
      method: 'elicitation/create',
      params: { sessionId: liveSid, mode: 'form', message: 'Confirm?' },
      respond: () => {},
      reject: () => {},
    });
    const pendingNow = mgr1.getAllPendingInteractions();
    permId = pendingNow.permissions[0].requestId;
    elicitId = pendingNow.elicitations[0].requestId;
    await new Promise((r) => setTimeout(r, 30));
    mgr1.respondPermission(liveSid, permId, 'selected', 'allow_once');
    await new Promise((r) => setTimeout(r, 30));
    mgr1.respondElicitation(liveSid, elicitId, 'accept', {});

    // Complete tool & emit final text
    await new Promise((r) => setTimeout(r, 20));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-build-1', status: 'completed' } },
    });
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Build succeeded.' } } },
    });
    promptResolvers.shift()?.();
    await turn0.completion;

    const afterTurn0 = mgr1.getCachedSnapshot(liveSid);
    assert.ok(afterTurn0);
    assert.equal(afterTurn0.isRunning, false);
    assert.equal(afterTurn0.turnStartedAt, null);
    const aMsg0 = afterTurn0.messages[1];
    assert.equal(aMsg0.role, 'assistant');
    assert.equal(aMsg0.timingSource, 'live');
    assert.equal(aMsg0.turnStatus, 'completed');
    assert.ok(typeof aMsg0.durationMs === 'number' && aMsg0.durationMs >= 80);
    assert.ok(typeof aMsg0.waitMs === 'number' && aMsg0.waitMs >= 50 && aMsg0.waitMs <= aMsg0.durationMs);

    const textBlocks0 = aMsg0.blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    assert.equal(textBlocks0.length, 2);
    assert.equal(textBlocks0[0].isTurnFinal, false);
    assert.ok(typeof textBlocks0[0].elapsedMs === 'number' && textBlocks0[0].elapsedMs < aMsg0.durationMs!);
    assert.equal(textBlocks0[1].isTurnFinal, true);
    assert.equal(textBlocks0[1].elapsedMs, aMsg0.durationMs);
    assert.equal(textBlocks0[1].waitMs, aMsg0.waitMs);

    const toolBlock0 = aMsg0.blocks.find((b) => b.kind === 'tool');
    assert.ok(toolBlock0 && toolBlock0.kind === 'tool');
    assert.ok(toolBlock0.tool.startedAt);
    assert.ok(toolBlock0.tool.completedAt);
    assert.ok(typeof toolBlock0.tool.durationMs === 'number' && toolBlock0.tool.durationMs >= 60);

    // Confirm message_meta_update deltas were broadcast
    assert.ok(
      wsEvents.some((e) => e.type === 'session_delta' && (e.patch as { kind?: string }).kind === 'message_meta_update')
    );

    // --- Part 2: Mid-turn steering + cancel during tool-only trailing step ---
    const turn1a = await mgr1.acceptAndStartPrompt(liveSid, 'Long task');
    await new Promise((r) => setTimeout(r, 20));
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
    });
    await new Promise((r) => setTimeout(r, 20));
    const turn1b = await mgr1.acceptAndStartPrompt(liveSid, 'Actually stop');
    assert.notEqual(turn1a.message.timestamp, undefined);
    assert.notEqual(turn1b.message.timestamp, undefined);
    emitter1.emit('notification', {
      method: 'session/update',
      params: { sessionId: liveSid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-long-2', name: 'run_command', title: 'sleep 99', status: 'in_progress' } },
    });
    await new Promise((r) => setTimeout(r, 25));
    await mgr1.cancelTurn(liveSid);
    while (promptResolvers.length > 0) promptResolvers.shift()?.({ stopReason: 'cancelled' });
    await Promise.all([turn1a.completion, turn1b.completion]);

    const afterTurn1 = mgr1.getCachedSnapshot(liveSid)!;
    const lastAssistant1 = afterTurn1.messages[afterTurn1.messages.length - 1];
    assert.equal(lastAssistant1.role, 'assistant');
    assert.equal(lastAssistant1.turnStatus, 'cancelled');
    assert.ok(typeof lastAssistant1.durationMs === 'number' && lastAssistant1.durationMs >= 40);
    // Final step was a tool -> NO text block is marked isTurnFinal on that message, and running tool is frozen cancelled
    assert.equal(lastAssistant1.blocks.some((b) => b.kind === 'text' && b.isTurnFinal), false);
    const cancelledTool = lastAssistant1.blocks.find((b) => b.kind === 'tool');
    assert.ok(cancelledTool && cancelledTool.kind === 'tool');
    assert.equal(cancelledTool.tool.status, 'cancelled');
    assert.ok(typeof cancelledTool.tool.durationMs === 'number' && cancelledTool.tool.durationMs >= 15);

    // --- Part 3: Restart recovery from TurnMetricsStore (.agy-webui.turn-metrics.json) ---
    const store2 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr2 = new SessionManager(acp1 as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store2,
      brainRoots: [brainRoot],
      bootId: 'boot-timing-2',
    });
    const rehydrated = await mgr2.loadOrGetSession(liveSid, wsDir, false, undefined, 20);
    assert.equal(rehydrated.messages[0].timingSource, 'cache');
    assert.equal(rehydrated.messages[0].timestamp, turn0.message.timestamp);
    const rehydratedA0 = rehydrated.messages[1];
    assert.equal(rehydratedA0.timingSource, 'cache');
    assert.equal(rehydratedA0.durationMs, aMsg0.durationMs);
    assert.equal(rehydratedA0.waitMs, aMsg0.waitMs);
    const rehydratedTool0 = rehydratedA0.blocks.find((b) => b.kind === 'tool');
    assert.ok(rehydratedTool0 && rehydratedTool0.kind === 'tool');
    assert.equal(rehydratedTool0.tool.durationMs, toolBlock0.tool.durationMs);
    // Steered turn both user prompts restored from cache
    assert.equal(rehydrated.messages[2].timestamp, turn1a.message.timestamp);
    assert.equal(rehydrated.messages[4].timestamp, turn1b.message.timestamp);
    assert.equal(rehydrated.messages[5].turnStatus, 'cancelled');

    // --- Part 4: CLI transcript.jsonl streaming backfill & no-fake-time fallback ---
    const histSid = '22222222-2222-4222-8222-222222222222';
    const noLogSid = '33333333-3333-4333-8333-333333333333';
    const histLogsDir = path.join(brainRoot, histSid, '.system_generated', 'logs');
    await fs.mkdir(histLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(histLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          created_at: '2026-12-03T11:00:00Z',
          content: '<USER_REQUEST>\nAnalyze logs\n</USER_REQUEST>',
        }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:00:05Z', tool_calls: [{ name: 'read_file' }] }),
        JSON.stringify({ type: 'GENERIC', content: 'huge tool output skipped by pre-filter' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:00:18Z', content: 'Checking files...' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-03T11:01:05Z', content: 'All clean!' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const emitterHist = new EventEmitter();
    const acpHist = Object.assign(emitterHist, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          const sid = String(params.sessionId);
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Analyze logs' } } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking files...' } } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-hist-1', name: 'read_file', title: 'app.log', status: 'completed' } },
          });
          emitterHist.emit('notification', {
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All clean!' } } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgrHist = new SessionManager(acpHist as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: new TurnMetricsStore(),
      brainRoots: [brainRoot],
    });
    const histSnap = await mgrHist.loadOrGetSession(histSid, wsDir, false, undefined, 20);
    assert.equal(histSnap.messages[0].timestamp, '2026-12-03T11:00:00Z');
    assert.equal(histSnap.messages[0].timingSource, 'transcript');
    const histA = histSnap.messages[1];
    assert.equal(histA.timingSource, 'transcript');
    assert.equal(histA.durationMs, 65_000);
    assert.equal(histA.waitMs, undefined, 'Transcript backfill must NEVER fabricate waitMs');
    const histTexts = histA.blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    assert.equal(histTexts[0].elapsedMs, 18_000);
    assert.equal(histTexts[0].isTurnFinal, false);
    assert.equal(histTexts[1].elapsedMs, 65_000);
    assert.equal(histTexts[1].isTurnFinal, true);
    const histTool = histA.blocks.find((b) => b.kind === 'tool');
    assert.ok(histTool && histTool.kind === 'tool');
    assert.equal(histTool.tool.startedAt, undefined, 'Historical tool without cache must not fabricate timestamps');

    // No cache & no transcript -> MUST NOT show fake timestamps
    const noLogSnap = await mgrHist.loadOrGetSession(noLogSid, wsDir, false, undefined, 20);
    assert.equal(noLogSnap.messages[0].timestamp, undefined);
    assert.equal(noLogSnap.messages[1].durationMs, undefined);
    assert.equal(noLogSnap.messages[1].timestamp, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R23-01: turnStatus prioritizes ACP stopReason and rolls back local wasCancelled when cancel notify fails', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r2301-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '44444444-4444-4444-8444-444444444444';
    const emitter = new EventEmitter();
    const promptQueue: Array<(res?: Record<string, unknown>) => void> = [];
    let failNextCancelNotify = false;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          return new Promise<Record<string, unknown> | undefined>((resolve) => promptQueue.push(resolve));
        }
        return {};
      },
      async notify(method: string) {
        if (method === 'session/cancel' && failNextCancelNotify) {
          failNextCancelNotify = false;
          throw new Error('cancel transport write failed');
        }
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store = new TurnMetricsStore({ filePath: metricsFile });
    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store,
    });
    await mgr.createSession(wsDir);

    // Case 1: ACP returns stopReason='cancelled' WITHOUT calling local cancelTurn() -> turnStatus MUST be 'cancelled'
    const t1 = await mgr.acceptAndStartPrompt(sid, 'turn-external-cancel');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial 1' } } },
    });
    promptQueue.shift()?.({ stopReason: 'cancelled' });
    await t1.completion;
    const snap1 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap1.messages[snap1.messages.length - 1].turnStatus, 'cancelled');
    assert.equal(store.getSessionMetrics(sid)[0].status, 'cancelled');

    // Case 2: cancelTurn() notify fails -> local wasCancelled MUST be rolled back so normal completion (even without stopReason) is 'completed'
    const t2 = await mgr.acceptAndStartPrompt(sid, 'turn-cancel-notify-fails');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed 2' } } },
    });
    failNextCancelNotify = true;
    await assert.rejects(() => mgr.cancelTurn(sid), /cancel transport write failed/);
    promptQueue.shift()?.({});
    await t2.completion;
    const snap2 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap2.messages[snap2.messages.length - 1].turnStatus, 'completed');
    assert.equal(store.getSessionMetrics(sid)[1].status, 'completed');

    // Case 3: cancelTurn() succeeds right as ACP already finishes with authoritative stopReason='end_turn' -> 'completed'
    const t3 = await mgr.acceptAndStartPrompt(sid, 'turn-late-cancel-race');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed 3' } } },
    });
    await mgr.cancelTurn(sid);
    promptQueue.shift()?.({ stopReason: 'end_turn' });
    await t3.completion;
    const snap3 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap3.messages[snap3.messages.length - 1].turnStatus, 'completed');
    assert.equal(store.getSessionMetrics(sid)[2].status, 'completed');

    // Case 4: cancelTurn() succeeds and ACP omits stopReason -> falls back to local wasCancelled -> 'cancelled'
    const t4 = await mgr.acceptAndStartPrompt(sid, 'turn-fallback-cancel');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial 4' } } },
    });
    await mgr.cancelTurn(sid);
    promptQueue.shift()?.({});
    await t4.completion;
    const snap4 = mgr.getCachedSnapshot(sid)!;
    assert.equal(snap4.messages[snap4.messages.length - 1].turnStatus, 'cancelled');
    assert.equal(store.getSessionMetrics(sid)[3].status, 'cancelled');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Thought block live timing, TurnMetricsStore persistence, no-fake-time history, and CliBridge Xhigh option label', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-thought-timing-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);

    // 1. Default session options label `xhigh` as `Xhigh`
    const cli = new CliBridge({
      agyBin: 'agy',
      agySettingsPath: settingsPath,
      quotaCacheTtlMs: 300_000,
      childEnv: process.env,
    } as unknown as ServerConfig);
    const defaults = cli.getDefaultSessionOptions();
    const thoughtOpt = defaults.configOptions.find((o) => o.id === 'thought_level');
    assert.equal(thoughtOpt?.options.find((o) => o.value === 'xhigh')?.name, 'Xhigh');

    // 2. Live thought block receives startedAt on delta, freezes durationMs when text starts, and persists across restart
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);
    const sid = '55555555-5555-4555-8555-555555555555';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        if (method === 'session/load') {
          const loadSid = String(params.sessionId);
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Think deeply' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing problem...' } } },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: { sessionId: loadSid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } } },
          });
          return { configOptions: [], modes: null };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const store1 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr1 = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store1,
    });
    await mgr1.createSession(wsDir);
    const wsEvents: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        wsEvents.push(JSON.parse(raw) as Record<string, unknown>);
      },
      on() {},
    };
    await mgr1.subscribe(fakeWs as unknown as import('ws').WebSocket, sid, true);

    const turn = await mgr1.acceptAndStartPrompt(sid, 'Think deeply');
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing ' } } },
    });
    const thoughtDelta = wsEvents.find(
      (e) => e.type === 'session_delta' && (e.patch as { kind?: string; blockKind?: string }).kind === 'block_text_delta' && (e.patch as { blockKind?: string }).blockKind === 'thought'
    );
    assert.ok(thoughtDelta);
    assert.ok((thoughtDelta.patch as { startedAt?: string }).startedAt, 'New live thought block delta must emit startedAt');

    await new Promise((r) => setTimeout(r, 35));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'problem...' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Switching to assistant text freezes the thought block duration
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer.' } } },
    });
    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const liveSnap = mgr1.getCachedSnapshot(sid)!;
    const thoughtBlk = liveSnap.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(thoughtBlk && thoughtBlk.kind === 'thought');
    assert.ok(thoughtBlk.startedAt);
    assert.ok(thoughtBlk.completedAt);
    assert.ok(typeof thoughtBlk.durationMs === 'number' && thoughtBlk.durationMs >= 45);

    // 3. Reload in a fresh SessionManager with persisted TurnMetricsStore restores thought timing
    const store2 = new TurnMetricsStore({ filePath: metricsFile });
    const mgr2 = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: store2,
    });
    const rehydrated = await mgr2.loadOrGetSession(sid, wsDir, false, undefined, 20);
    const cachedThought = rehydrated.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(cachedThought && cachedThought.kind === 'thought');
    assert.equal(cachedThought.startedAt, thoughtBlk.startedAt);
    assert.equal(cachedThought.completedAt, thoughtBlk.completedAt);
    assert.equal(cachedThought.durationMs, thoughtBlk.durationMs);

    // 4. Reload without TurnMetricsStore MUST NOT fabricate thought timestamps
    const mgrNoCache = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      turnMetrics: new TurnMetricsStore(),
    });
    const uncached = await mgrNoCache.loadOrGetSession(sid, wsDir, false, undefined, 20);
    const uncachedThought = uncached.messages[1].blocks.find((b) => b.kind === 'thought');
    assert.ok(uncachedThought && uncachedThought.kind === 'thought');
    assert.equal(uncachedThought.startedAt, undefined);
    assert.equal(uncachedThought.durationMs, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Intermediate text auto-finalizes at exact lastChunkAtMs after idle pause; thought timing anchors to post-tool reasoning start', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-idle-thought-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '66666666-6666-4666-8666-666666666666';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      textIdleFinalizeMs: 45,
      agySettingsPath: settingsPath,
    });
    await mgr.createSession(wsDir);
    const wsMetaPatches: Array<Record<string, unknown>> = [];
    const fakeWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        const parsed = JSON.parse(raw) as { type?: string; patch?: { kind?: string } };
        if (parsed.type === 'session_delta' && parsed.patch?.kind === 'message_meta_update') {
          wsMetaPatches.push(parsed.patch as Record<string, unknown>);
        }
      },
      on() {},
    };
    await mgr.subscribe(fakeWs as unknown as import('ws').WebSocket, sid, true);

    const turn = await mgr.acceptAndStartPrompt(sid, 'Run slow verification');
    // Start a background tool (runs ~220ms total)
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'bg-task-1', name: 'run_command', title: 'npm test', status: 'in_progress' } },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Model outputs intermediate progress card while background tool runs, then pauses
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running verification...' } } },
    });
    const textFinishedApproxMs = Date.now();
    // Wait > textIdleFinalizeMs (45ms) so provisional finalize fires BEFORE tool finishes!
    await new Promise((r) => setTimeout(r, 90));

    const midSnap = mgr.getCachedSnapshot(sid)!;
    const midText = midSnap.messages[1].blocks.find((b) => b.kind === 'text');
    assert.ok(midText && midText.kind === 'text');
    assert.equal(midText.isTurnFinal, false);
    assert.ok(midText.timestamp, 'Intermediate text card must auto-finalize after idle pause');
    const midTsMs = Date.parse(midText.timestamp);
    assert.ok(
      Math.abs(midTsMs - textFinishedApproxMs) < 40,
      `Expected timestamp near last chunk (${textFinishedApproxMs}), got ${midTsMs}`
    );
    assert.equal(wsMetaPatches.length, 1);

    // Wait another 90ms while background tool is still running, then complete the tool
    await new Promise((r) => setTimeout(r, 90));
    const toolDoneMs = Date.now();
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg-task-1', status: 'completed' } },
    });

    // Model silently reasons for ~80ms before bursting a single agent_thought_chunk right before closing text
    await new Promise((r) => setTimeout(r, 80));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Summary of silent reasoning' } } },
    });
    await new Promise((r) => setTimeout(r, 10));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All checks passed.' } } },
    });
    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const finalSnap = mgr.getCachedSnapshot(sid)!;
    const blocks = finalSnap.messages[1].blocks;
    const textBlocks = blocks.filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text');
    const thoughtBlk = blocks.find((b) => b.kind === 'thought');
    assert.equal(textBlocks.length, 2);
    // Intermediate card preserved its exact early timestamp (never overwritten by the 180ms-later thought arrival!)
    assert.equal(textBlocks[0].timestamp, midText.timestamp);
    assert.equal(textBlocks[0].elapsedMs, midText.elapsedMs);
    assert.equal(textBlocks[0].isTurnFinal, false);
    assert.equal(textBlocks[1].isTurnFinal, true);

    // Thought block anchored to toolDoneMs (captured the ~80ms silent reasoning, excluded the ~200ms background tool!)
    assert.ok(thoughtBlk && thoughtBlk.kind === 'thought');
    assert.ok(thoughtBlk.startedAt);
    assert.ok(Math.abs(Date.parse(thoughtBlk.startedAt) - toolDoneMs) < 35);
    assert.ok(
      typeof thoughtBlk.durationMs === 'number' && thoughtBlk.durationMs >= 70 && thoughtBlk.durationMs < 180,
      `Expected thought duration to capture ~90ms reasoning without preceding 200ms tool, got ${thoughtBlk.durationMs}ms`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R24-01 & R24-02: post-plan thought starts a fresh timed block and non-text updates do not delay intermediate text auto-finalize', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-r24-'));
  try {
    const wsDir = path.join(tmpDir, 'ws');
    await fs.mkdir(wsDir, { recursive: true });
    const settingsPath = path.join(tmpDir, 'settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ trustedWorkspaces: [wsDir] }), 'utf8');
    const ws = new WorkspaceService({
      agySettingsPath: settingsPath,
      extraWorkspaces: [],
      projectRoot: wsDir,
    } as unknown as ServerConfig);

    const sid = '77777777-7777-4777-8777-777777777777';
    const emitter = new EventEmitter();
    let resolvePrompt: (() => void) | null = null;
    const acp = Object.assign(emitter, {
      async request(method: string) {
        if (method === 'session/new') return { sessionId: sid, configOptions: [], modes: null };
        if (method === 'session/prompt') {
          await new Promise<void>((r) => {
            resolvePrompt = r;
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.22', stderrTail: [] }),
    });

    const mgr = new SessionManager(acp as unknown as AcpClient, ws, {
      initialMetaWaitMs: 0,
      textIdleFinalizeMs: 70,
      agySettingsPath: settingsPath,
    });
    await mgr.createSession(wsDir);

    const turn = await mgr.acceptAndStartPrompt(sid, 'Plan and think twice');
    // R24-01: plan -> thought1 -> in-place plan update -> thought2 -> text
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] } },
    });
    await new Promise((r) => setTimeout(r, 25));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thought phase 1' } } },
    });
    await new Promise((r) => setTimeout(r, 25));
    // Updating existing plan in place finalizes thought1 while keeping thought1 as the last block in msg.blocks
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'completed' }] } },
    });
    await new Promise((r) => setTimeout(r, 35));
    // Subsequent thought chunks MUST open a fresh thought block instead of appending onto finalized thought1
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thought phase 2' } } },
    });
    const midThoughts = mgr.getCachedSnapshot(sid)!.messages[1].blocks.filter((b) => b.kind === 'thought');
    assert.equal(midThoughts.length, 2, 'Post-plan thought must create a new block');
    assert.equal(midThoughts[1].completedAt, undefined, 'New thought block must remain live until next non-thought block');
    await new Promise((r) => setTimeout(r, 30));

    // R24-02: Emit intermediate text, then spam non-text usage_update events within the 70ms idle window
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Progress update' } } },
    });
    await new Promise((r) => setTimeout(r, 35));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1000, size: 100000 } },
    });
    await new Promise((r) => setTimeout(r, 30));
    emitter.emit('notification', {
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 1200, size: 100000 } },
    });
    // Total elapsed since text chunk is now ~65ms; waiting 30ms more (~95ms total) MUST have auto-finalized
    // even though the last usage_update was only 30ms ago (< 70ms)!
    await new Promise((r) => setTimeout(r, 30));
    const afterUsageSnap = mgr.getCachedSnapshot(sid)!;
    const textBlk = afterUsageSnap.messages[1].blocks.find((b) => b.kind === 'text');
    assert.ok(textBlk && textBlk.kind === 'text');
    assert.ok(textBlk.timestamp, 'Non-text usage_update events must NOT postpone intermediate text idle finalize');

    (resolvePrompt as (() => void) | null)?.();
    await turn.completion;

    const finalThoughts = mgr.getCachedSnapshot(sid)!.messages[1].blocks.filter((b) => b.kind === 'thought');
    assert.equal(finalThoughts.length, 2);
    assert.ok(typeof finalThoughts[0].durationMs === 'number' && finalThoughts[0].durationMs >= 35);
    assert.ok(typeof finalThoughts[1].durationMs === 'number' && finalThoughts[1].durationMs >= 50);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

async function writeNativeTranscript(brainRoot: string, sessionId: string, steps: object[]) {
  const logs = path.join(brainRoot, sessionId, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  await fs.appendFile(path.join(logs, 'transcript_full.jsonl'), steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
}

function nativeCheckpoint(step_index: number, summary = 'Keep the reference code **QA-73F8**.') {
  return {
    step_index, type: 'CHECKPOINT', status: 'DONE', source: 'SYSTEM',
    created_at: '2026-12-10T05:00:00Z', content: `# Resuming from a compaction\n<summary>\n${summary}\n</summary>`,
    input_tokens: 1234, cache_read_tokens: 50000, output_tokens: 85,
  };
}

test('CompactionHistory restores full native summaries in order and compares only ordinary model inputs', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-checkpoint-history-'));
  try {
    const sid = '6929d609-c9ab-4fe3-ad70-58423769bf6a';
    const metadata = path.join(root, 'automatic.json');
    const makeUser = (step_index: number, content: string) => ({ step_index, content, type: 'USER_INPUT', source: 'USER_EXPLICIT' });
    const model = (step_index: number, input_tokens: number, cache_read_tokens: number) => ({
      step_index, type: 'PLANNER_RESPONSE', input_tokens, cache_read_tokens,
    });
    const summary = 'Code QA-73F8. ' + 'Long native summary. '.repeat(300);
    const next = '/compact is a slash command. Continue the conversation.';
    await writeNativeTranscript(root, sid, [
      makeUser(0, 'first'), model(1, 50000, 200000), makeUser(2, '<USER_REQUEST>\n/compact\n</USER_REQUEST>'),
      nativeCheckpoint(3, summary), makeUser(4, next), model(5, 11400, 20000),
      { ...nativeCheckpoint(6), content: '# Resuming from a compaction\n\n# User Requests\n1. Long request\n<truncated 10898 bytes>\n\nNOTE: The output was truncated because it was too long. Use a more targeted query or a smaller range to get the information you need.' },
    ]);
    const dir = path.join(root, sid, '.system_generated', 'logs');
    await fs.writeFile(path.join(dir, 'transcript.jsonl'), JSON.stringify({ ...nativeCheckpoint(3), content: 'Truncated' }) + '\n');
    const history = new CompactionHistory([root], metadata);
    const entries = await history.read(sid);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].summary, summary.trim());
    assert.equal(entries[0].tokensBefore, 250000);
    assert.equal(entries[0].tokensAfter, 31400);
    assert.equal(entries[1].tokensAfter, undefined);
    assert.equal(entries[1].summary, undefined);
    history.markAutomatic(history.toMessage(sid, entries[0]));
    const replay = makeEmptyManagedState({ sessionId: sid, isReplaying: true });
    for (const [role, text] of [['user', 'first'], ['agent', 'first answer'], ['user', '/compact'], ['user', next], ['agent', 'next answer'], ['user', '/compact']]) {
      applyAcpSessionUpdate(replay, { sessionUpdate: `${role}_message_chunk`, content: { type: 'text', text } });
    }
    const restored = replay.messages;
    const pending = await new CompactionHistory([root], metadata).restore(sid, restored);
    assert.deepEqual(restored.map((m) => m.role), ['user', 'assistant', 'system', 'user', 'assistant', 'system']);
    assert.equal(restored[2].id, `compact_${sid}_3`);
    assert.equal(restored[2].compaction?.trigger, 'auto');
    assert.deepEqual(restored[3].blocks.map((b) => b.kind === 'text' && b.text), [next]);
    assert.equal(pending?.id, `compact_${sid}_6`);
    assert.deepEqual(await history.read('../other'), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('SessionManager records TTFT, TPS and cache hit rate and confirms each /compact using its native checkpoint', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-metrics-compact-'));
  try {
    const metricsFile = path.join(tmpDir, TURN_METRICS_FILE_NAME);
    const settingsPath = path.join(tmpDir, 'settings.json');
    const webuiSettingsPath = path.join(tmpDir, '.agy-webui.settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'gemini-4-neon', thoughtLevel: 'high' }), 'utf8');
    await fs.writeFile(
      webuiSettingsPath,
      JSON.stringify({ defaultContextLimit: null, modelContextLimits: {}, autoCompact: false }),
      'utf8'
    );

    const emitter = new EventEmitter();
    const sid = 'a1c43608-e822-4c30-a308-ca5403de6a82';
    let created = 0;
    const compactIds: string[] = [];
    const acp = Object.assign(emitter, {
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          created += 1;
          return {
            sessionId: sid,
            modes: {
              currentModeId: 'auto',
              availableModes: [
                { id: 'default', name: 'Default' },
                { id: 'auto', name: 'Auto' },
              ],
            },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
            ],
          };
        }
        if (method === 'session/prompt') {
          const targetSid = String(params.sessionId);
          const [{ text }] = params.prompt as Array<{ text: string }>;
          if (text === '/compact') {
            compactIds.push(targetSid);
            await writeNativeTranscript(tmpDir, sid, [nativeCheckpoint(compactIds.length + 1)]);
            emitter.emit('notification', {
              method: 'session/update',
              params: { sessionId: targetSid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } } },
            });
            return { stopReason: 'end_turn' };
          }
          await new Promise((r) => setTimeout(r, 35));
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: targetSid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Analysis ready.' } },
            },
          });
          await new Promise((r) => setTimeout(r, 35));
          return {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 2000,
              cachedReadTokens: 8000,
              cachedWriteTokens: 0,
              outputTokens: 150,
              thoughtTokens: 50,
            },
          };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.27', stderrTail: [] }),
    });

    const norm = normalizeWorkspacePath(tmpDir);
    const ws = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const store = new TurnMetricsStore({ filePath: metricsFile });
    const mgr = new SessionManager(acp as never, ws as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      webuiSettingsPath,
      brainRoots: [tmpDir],
      turnMetrics: store,
    });

    await mgr.createSession(tmpDir);
    const turn = await mgr.acceptAndStartPrompt(sid, 'Analyze repo');
    await turn.completion;

    const snap = mgr.getCachedSnapshot(sid)!;
    const assistantMsg = snap.messages.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg?.metrics, 'Expected live TTFT/TPS/cache metrics on assistant message');
    assert.ok((assistantMsg.metrics.ttftMs ?? -1) >= 20);
    assert.ok((assistantMsg.metrics.tps ?? 0) > 0);
    assert.equal(assistantMsg.metrics.cacheHitRate, 0.8);
    assert.equal(assistantMsg.metrics.outputTokens, 150);

    await Promise.all([mgr.compactSession(snap.sessionId), mgr.compactSession(snap.sessionId)]);
    await mgr.compactSession(snap.sessionId);
    assert.deepEqual(compactIds, [snap.sessionId, snap.sessionId]);
    assert.equal(created, 1);
    const after = mgr.getCachedSnapshot(snap.sessionId)!;
    assert.equal(after.cwd, snap.cwd);
    assert.equal(after.isCompacting, false);
    assert.deepEqual(after.messages.filter((m) => !m.compaction), snap.messages);
    assert.deepEqual(after.messages.filter((m) => m.compaction).map((m) => m.id), [`compact_${sid}_2`, `compact_${sid}_3`]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SessionManager auto-compacts an overloaded reloaded session before sending the prompt once to the original ID', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-precompact-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const webuiSettingsPath = path.join(tmpDir, '.agy-webui.settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'gemini-4-neon', thoughtLevel: 'high' }), 'utf8');
    await fs.writeFile(
      webuiSettingsPath,
      JSON.stringify({ defaultContextLimit: 10000, modelContextLimits: {}, autoCompact: true }),
      'utf8'
    );

    const emitter = new EventEmitter();
    const sid = 'bc48e74f-2cb0-4f6d-97be-17a9a48fc530';
    const promptsBySession = new Map<string, string[]>();
    const acp = Object.assign(emitter, {
      async notify() {},
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/load') {
          setTimeout(() => {
            emitter.emit('notification', {
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'usage_update', used: 15000, size: 1048576 },
              },
            });
          }, 5);
          return {
            modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
            ],
          };
        }
        assert.notEqual(method, 'session/new');
        if (method === 'session/prompt') {
          const targetSid = String(params.sessionId);
          const blocks = Array.isArray(params.prompt) ? (params.prompt as Array<{ text?: string }>) : [];
          const txt = blocks.map((b) => b.text || '').join('\n');
          promptsBySession.set(targetSid, [...(promptsBySession.get(targetSid) || []), txt]);
          if (txt === '/compact') {
            await writeNativeTranscript(tmpDir, sid, [
              { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 11000, cache_read_tokens: 4000 },
              nativeCheckpoint(5),
            ]);
            return { stopReason: 'end_turn' };
          }
          await writeNativeTranscript(tmpDir, sid, [
            { step_index: 6, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: txt },
            { step_index: 7, type: 'PLANNER_RESPONSE', input_tokens: 2500, cache_read_tokens: 1300 },
          ]);
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: targetSid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continued cleanly.' } },
            },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: targetSid,
              update: {
                sessionUpdate: 'usage_update',
                used: 15500,
                size: 1048576,
              },
            },
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.27', stderrTail: [] }),
    });

    const norm = normalizeWorkspacePath(tmpDir);
    const ws = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(acp as never, ws as never, {
      initialMetaWaitMs: 60,
      agySettingsPath: settingsPath,
      webuiSettingsPath,
      brainRoots: [tmpDir],
    });

    const wsEvents: Array<Record<string, unknown>> = [];
    const mockWs = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        wsEvents.push(JSON.parse(raw) as Record<string, unknown>);
      },
      on() {},
    };
    mgr.registerSocket(mockWs as never);

    const loaded = await mgr.loadOrGetSession(sid, tmpDir);
    await mgr.subscribe(mockWs as never, sid);
    assert.equal(loaded.usage?.used, 15000);
    assert.equal(loaded.usage?.size, 10000);

    const turn = await mgr.acceptAndStartPrompt(sid, '继续执行任务');
    await turn.completion;

    assert.deepEqual([...promptsBySession], [[sid, ['/compact', '继续执行任务']]]);
    assert.ok(wsEvents.every((e) => !e.sessionId || e.sessionId === sid));
    assert.ok(wsEvents.some((e) => (e.patch as { kind?: string; isCompacting?: boolean })?.kind === 'compaction_state'));
    const result = mgr.getCachedSnapshot(sid)!;
    assert.deepEqual(result.messages.map((m) => m.role), ['system', 'user', 'assistant']);
    assert.deepEqual(result.messages[0].compaction, {
      trigger: 'auto', summary: 'Keep the reference code **QA-73F8**.', tokensBefore: 15000, tokensAfter: 3800,
    });
    assert.ok(wsEvents.some((e) => (e.patch as { kind?: string })?.kind === 'compaction_usage'));
    assert.equal(result.isCompacting, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SessionManager pauses mid-turn between tools when live usage_update crosses configured limit and auto-resumes', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-midcompact-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const webuiSettingsPath = path.join(tmpDir, '.agy-webui.settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'gemini-4-neon', thoughtLevel: 'high' }), 'utf8');
    await fs.writeFile(
      webuiSettingsPath,
      JSON.stringify({ defaultContextLimit: 10000, modelContextLimits: {}, autoCompact: true }),
      'utf8'
    );

    const emitter = new EventEmitter();
    const sid = '619cde72-04b7-42db-a431-18597644eca0';
    let created = 0;
    let cancelCalls = 0;
    let cancelCallsBeforeToolDone = -1;
    let resolveCancelledPrompt: ((val: { stopReason: string }) => void) | null = null;
    const promptsBySession = new Map<string, string[]>();

    const acp = Object.assign(emitter, {
      async notify(method: string) {
        if (method === 'session/cancel') {
          cancelCalls += 1;
          resolveCancelledPrompt?.({ stopReason: 'cancelled' });
          resolveCancelledPrompt = null;
        }
      },
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          created += 1;
          return {
            sessionId: sid,
            modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
            ],
          };
        }
        if (method === 'session/prompt') {
          const targetSid = String(params.sessionId);
          const blocks = Array.isArray(params.prompt) ? (params.prompt as Array<{ text?: string }>) : [];
          const txt = blocks.map((b) => b.text || '').join('\n');
          const list = promptsBySession.get(targetSid) || [];
          list.push(txt);
          promptsBySession.set(targetSid, list);

          if (txt === '/compact') {
            await writeNativeTranscript(tmpDir, sid, [nativeCheckpoint(5)]);
            return { stopReason: 'end_turn' };
          }
          if (list.length === 1) {
            return await new Promise<{ stopReason: string }>((resolve) => {
              resolveCancelledPrompt = resolve;
              emitter.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: targetSid,
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'tc-1',
                    title: 'Editing file',
                    kind: 'edit',
                    status: 'in_progress',
                  },
                },
              });
              emitter.emit('notification', {
                method: 'session/update',
                params: {
                  sessionId: targetSid,
                  update: { sessionUpdate: 'usage_update', used: 12000, size: 1048576 },
                },
              });
              setTimeout(() => {
                cancelCallsBeforeToolDone = cancelCalls;
                emitter.emit('notification', {
                  method: 'session/update',
                  params: {
                    sessionId: targetSid,
                    update: {
                      sessionUpdate: 'tool_call_update',
                      toolCallId: 'tc-1',
                      status: 'completed',
                    },
                  },
                });
              }, 25);
            });
          }

          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: targetSid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Resumed task done.' },
              },
            },
          });
          emitter.emit('notification', {
            method: 'session/update',
            params: {
              sessionId: targetSid,
              update: { sessionUpdate: 'usage_update', used: 13000, size: 1048576 },
            },
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.27', stderrTail: [] }),
    });

    const norm = normalizeWorkspacePath(tmpDir);
    const ws = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(acp as never, ws as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      webuiSettingsPath,
      brainRoots: [tmpDir],
    });

    await mgr.createSession(tmpDir);
    const turn = await mgr.acceptAndStartPrompt(sid, '执行多步长任务');
    await turn.completion;

    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (!mgr.getCachedSnapshot(sid)?.isRunning && (promptsBySession.get(sid)?.length ?? 0) >= 3) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(cancelCallsBeforeToolDone, 0, 'Must wait for in-progress tool completion before cancelling');
    assert.equal(cancelCalls, 1);
    assert.equal(created, 1);
    assert.deepEqual([...promptsBySession.keys()], [sid]);
    assert.deepEqual(promptsBySession.get(sid), ['执行多步长任务', '/compact', '请从刚才暂停处继续完成当前任务。']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SessionManager preserves explicit fork titles and hides side chats after restart', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-fork-'));
  try {
    const parentId = 'sess-parent';
    const forkIds: string[] = [];
    const commands: Array<[method: string, id: unknown]> = [];
    let failFork = false;
    const acp = Object.assign(new EventEmitter(), {
      async request(method: string, params: Record<string, unknown>) {
        commands.push([method, params.sessionId]);
        if (method === 'session/list') {
          return { sessions: [parentId, ...forkIds].map((sessionId) => ({ sessionId, cwd: tmpDir, title: 'Original title' })) };
        }
        assert.notEqual(method, 'session/new', 'Fork and /btw must not fall back to a blank session');
        if (method === 'session/fork') {
          assert.equal(params.sessionId, parentId);
          assert.equal(params.cwd, tmpDir);
          if (failFork) throw new Error('fork unavailable');
          const sessionId = `sess-child-${forkIds.length}`;
          forkIds.push(sessionId);
          return { sessionId };
        }
        if (method === 'session/load') {
          acp.emit('notification', {
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Original title' } },
          });
          acp.emit('notification', {
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Original message' } } },
          });
        }
        return {};
      },
    });
    const wsInfo = { path: tmpDir, normalizedPath: normalizeWorkspacePath(tmpDir) };
    const workspaces = { listTrusted: () => [wsInfo], assertTrusted: () => wsInfo };
    const options = { initialMetaWaitMs: 0, sessionLabelsPath: path.join(tmpDir, 'labels.json') };
    const manager = () => new SessionManager(acp as never, workspaces as never, options);
    const mgr = manager();
    const fork = await mgr.forkSession(parentId, undefined, 'fork');
    assert.equal(fork.title, 'fork: Original title');
    assert.equal(fork.messages.length, 1, 'The explicit fork replays inherited messages');
    const side = await mgr.forkSession(parentId, undefined, 'side');
    assert.equal(side.title, '侧聊 /btw');
    assert.equal(side.messages.length, 0, 'The side panel must not replay the main chat');
    assert.notEqual(side.sessionId, fork.sessionId);
    const restarted = manager();
    const list = await restarted.listSessions();
    assert.deepEqual(list.map(({ sessionId, title }) => [sessionId, title]), [
      [parentId, 'Original title'], [fork.sessionId, 'fork: Original title'],
    ]);
    assert.equal((await restarted.loadOrGetSession(fork.sessionId)).title, 'fork: Original title');
    failFork = true;
    await assert.rejects(restarted.forkSession(parentId, undefined, 'side'), /fork unavailable/);
    assert.equal(commands.filter(([method]) => method === 'session/fork').length, 3);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Sidebar actions rename or delete only the selected trusted conversation', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-sidebar-'));
  const target = 'e2705c94-1878-4d1a-90b2-feb0e6eb2e01';
  const neighbor = 'e2705c94-1878-4d1a-90b2-feb0e6eb2e02';
  const denied = 'e2705c94-1878-4d1a-90b2-feb0e6eb2e03';
  const records = new Map([target, neighbor, denied].map((sessionId) => [sessionId, {
    sessionId,
    cwd: sessionId === denied ? path.join(tmpDir, 'untrusted') : tmpDir,
    title: 'Identical title',
  }]));
  const calls: string[] = [];
  let previewFailed = false;
  let deletionFailed = false;
  const fakeAcp = Object.assign(new EventEmitter(), {
    async request(method: string) {
      return method === 'session/list' ? { sessions: [...records.values()] } : {};
    },
    async stopForMaintenance() { calls.push('stop'); },
    async resumeAfterMaintenance() { calls.push('resume'); },
  });
  const cli = {
    async previewConversationDeletion(id: string) {
      calls.push(`preview:${id}`);
      if (previewFailed) throw new Error('preview failed');
      return '416.0 KB';
    },
    async deleteConversation(id: string) {
      calls.push(`delete:${id}`);
      if (deletionFailed) throw new Error('file locked');
      records.delete(id);
    },
  };
  const config = { projectRoot: tmpDir, extraWorkspaces: [tmpDir], trustProxy: 'loopback' } as ServerConfig;
  const workspaces = new WorkspaceService(config);
  const token = 'sidebar-fixture-auth-token-1234';
  const auth = new AuthService(token, 'loopback');
  const options = { initialMetaWaitMs: 0, brainRoots: [], sessionLabelsPath: path.join(tmpDir, 'labels.json') };
  const makeManager = () => new SessionManager(fakeAcp as never, workspaces, options);
  const manager = makeManager();
  const app = express();
  app.use(express.json());
  app.use('/api', createApiRouter({ config, auth, workspaces, sessions: manager, acp: fakeAcp as never, cli: cli as never }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions`;
  const request = (suffix: string, method = 'GET', body?: object) => fetch(`${base}/${suffix}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  try {
    const renamed = await request(`${target}/name`, 'PUT', { title: '  WebUI name  ' });
    assert.equal(renamed.status, 200);
    assert.deepEqual(await renamed.json(), { title: 'WebUI name' });
    assert.equal(records.get(target)?.title, 'Identical title');
    assert.deepEqual((await makeManager().listSessions()).map((s) => [s.sessionId, s.title]), [
      [target, 'WebUI name'], [neighbor, 'Identical title'],
    ]);
    assert.equal((await request(`${denied}/name`, 'PUT', { title: 'Not allowed' })).status, 404);
    assert.equal((await request(target.slice(0, 8), 'DELETE')).status, 400);
    assert.equal((await request(denied, 'DELETE')).status, 404);
    assert.equal(calls.length, 0);

    const preview = await request(`${target}/delete-preview`);
    assert.deepEqual(await preview.json(), { size: '416.0 KB' });
    assert.equal(preview.headers.get('cache-control'), 'private, no-store');
    assert.ok(records.has(target));
    const cookie = auth.createSessionCookieValue();
    const crossOrigin = await fetch(`${base}/${target}`, {
      method: 'DELETE', headers: { Origin: 'https://example.invalid', Cookie: `agy_webui_session=${cookie}` },
    });
    assert.equal(crossOrigin.status, 403);
    assert.deepEqual(calls, [`preview:${target}`]);

    previewFailed = true;
    assert.equal((await request(target, 'DELETE')).status, 500);
    assert.ok(records.has(target));
    assert.ok(!calls.includes('stop'));
    previewFailed = false;
    deletionFailed = true;
    assert.equal((await request(target, 'DELETE')).status, 500);
    assert.ok(records.has(target));
    assert.deepEqual(calls.slice(-4), [`preview:${target}`, 'stop', `delete:${target}`, 'resume']);
    deletionFailed = false;
    const deleted = await request(target, 'DELETE');
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { ok: true });
    assert.ok(!records.has(target) && records.has(neighbor) && records.has(denied));
    assert.deepEqual(calls.slice(-4), [`preview:${target}`, 'stop', `delete:${target}`, 'resume']);
    assert.equal((await request(`${target}/delete-preview`)).status, 404);
    assert.equal(auth.verifySessionCookieValue(cookie), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('SessionManager stops a running turn for manual compaction and leaves it in the same session even on failure', async () => {
  const { EventEmitter } = await import('node:events');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-webui-stopcompact-'));
  try {
    const settingsPath = path.join(tmpDir, 'settings.json');
    const webuiSettingsPath = path.join(tmpDir, '.agy-webui.settings.json');
    await fs.writeFile(settingsPath, JSON.stringify({ model: 'gemini-4-neon', thoughtLevel: 'high' }), 'utf8');
    await fs.writeFile(
      webuiSettingsPath,
      JSON.stringify({ defaultContextLimit: null, modelContextLimits: {}, autoCompact: false }),
      'utf8'
    );

    const emitter = new EventEmitter();
    const sid = '7904f912-ab94-42b8-8783-5b81ccd3599c';
    let created = 0;
    let cancelCalls = 0;
    let releaseRunning: ((val: { stopReason: string }) => void) | null = null;
    let failCompaction = true;

    const acp = Object.assign(emitter, {
      async notify(method: string) {
        if (method === 'session/cancel') {
          cancelCalls += 1;
          releaseRunning?.({ stopReason: 'cancelled' });
          releaseRunning = null;
        }
      },
      async request(method: string, params: Record<string, unknown>) {
        if (method === 'session/new') {
          created += 1;
          return {
            sessionId: sid,
            modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] },
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
            ],
          };
        }
        if (method === 'session/prompt') {
          assert.equal(params.sessionId, sid);
          const [{ text }] = params.prompt as Array<{ text: string }>;
          if (text !== '/compact') {
            return await new Promise<{ stopReason: string }>((resolve) => { releaseRunning = resolve; });
          }
          return { stopReason: failCompaction ? 'cancelled' : 'end_turn' };
        }
        return {};
      },
      getStatus: () => ({ connected: true, serverName: 'ACP', version: '1.5.27', stderrTail: [] }),
    });

    const norm = normalizeWorkspacePath(tmpDir);
    const ws = {
      listTrusted: () => [{ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }],
      assertTrusted: () => ({ id: '1', name: 'tmp', path: tmpDir, normalizedPath: norm, exists: true, source: 'env' as const }),
    };

    const mgr = new SessionManager(acp as never, ws as never, {
      initialMetaWaitMs: 0,
      agySettingsPath: settingsPath,
      webuiSettingsPath,
      brainRoots: [tmpDir],
    });

    await mgr.createSession(tmpDir);
    const turn = await mgr.acceptAndStartPrompt(sid, '长任务进行中');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mgr.getCachedSnapshot(sid)?.isRunning, true);

    await assert.rejects(mgr.compactSession(sid), /未完成原地压缩/);
    await turn.completion;
    assert.equal(cancelCalls, 1);
    const stopped = mgr.getCachedSnapshot(sid)!;
    assert.equal(stopped.isCompacting, false);
    assert.equal(stopped.isRunning, false);
    assert.deepEqual(stopped.messages, [turn.message]);
    failCompaction = false;
    await assert.rejects(mgr.compactSession(sid), /未能确认.*新的压缩摘要/);
    assert.equal(created, 1);
    assert.deepEqual(mgr.getCachedSnapshot(sid)?.messages, stopped.messages);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
