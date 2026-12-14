import type { ChatBlock, ChatMessage, SessionDeltaPatch, SessionSnapshot } from '../../shared/protocol.js';

type MessagePatch = Extract<SessionDeltaPatch, { messageId: string }>;
type MessageMetaPatch = Extract<MessagePatch, { kind: 'message_meta_update' }>;
type BlockMeta = NonNullable<MessageMetaPatch['blockMeta']>;

function appendBlockText(message: ChatMessage, patch: Extract<MessagePatch, { kind: 'block_text_delta' }>): ChatMessage {
  const blocks = [...message.blocks];
  const index = blocks.findIndex((block) => block.id === patch.blockId);
  const existing = blocks[index];
  if (existing?.kind === 'text') {
    blocks[index] = { id: existing.id, kind: 'text', text: existing.text + patch.delta };
  } else if (existing?.kind === 'thought') {
    blocks[index] = { ...existing, text: existing.text + patch.delta, modelCall: undefined };
  } else if (patch.blockKind === 'thought') {
    blocks.push({
      id: patch.blockId,
      kind: 'thought',
      text: patch.delta,
      ...(patch.startedAt ? { startedAt: patch.startedAt } : {}),
    });
  } else {
    blocks.push({ id: patch.blockId, kind: 'text', text: patch.delta });
  }
  return { ...message, blocks };
}

function upsertTool(message: ChatMessage, { tool }: Extract<MessagePatch, { kind: 'tool_upsert' }>): ChatMessage {
  const blocks = [...message.blocks];
  const index = blocks.findIndex((block) => block.kind === 'tool' && block.tool.toolCallId === tool.toolCallId);
  if (index >= 0) {
    blocks[index] = { id: blocks[index].id, kind: 'tool', tool };
  } else {
    blocks.push({ id: `blk_${tool.toolCallId}`, kind: 'tool', tool });
  }
  return { ...message, blocks };
}

function updatePlan(message: ChatMessage, { entries }: Extract<MessagePatch, { kind: 'plan_update' }>): ChatMessage {
  const blocks = [...message.blocks];
  const index = blocks.findIndex((block) => block.kind === 'plan');
  if (index >= 0) {
    blocks[index] = { id: blocks[index].id, kind: 'plan', entries };
  } else {
    blocks.push({ id: `blk_plan_${message.id}`, kind: 'plan', entries });
  }
  return { ...message, blocks };
}

function updateTextMeta(block: Extract<ChatBlock, { kind: 'text' }>, meta: BlockMeta): ChatBlock {
  return {
    ...block,
    ...(meta.timestamp !== undefined ? { timestamp: meta.timestamp } : {}),
    ...(meta.elapsedMs !== undefined ? { elapsedMs: meta.elapsedMs } : {}),
    ...(meta.waitMs !== undefined ? { waitMs: meta.waitMs } : {}),
    ...(meta.isTurnFinal !== undefined ? { isTurnFinal: meta.isTurnFinal } : {}),
    ...(meta.timingSource !== undefined ? { timingSource: meta.timingSource } : {}),
    ...(meta.stepUsage !== undefined ? { stepUsage: meta.stepUsage } : {}),
  };
}

function updateBlockMeta(block: ChatBlock, meta: BlockMeta): ChatBlock {
  if (block.id !== meta.blockId) return block;
  if (block.kind === 'text') return updateTextMeta(block, meta);
  if (block.kind !== 'thought') return block;
  return {
    ...block,
    ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
    ...(meta.completedAt !== undefined ? { completedAt: meta.completedAt } : {}),
    ...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
    ...(meta.modelCall !== undefined ? { modelCall: meta.modelCall ?? undefined } : {}),
  };
}

function updateMessageMeta(message: ChatMessage, { messageMeta, blockMeta }: MessageMetaPatch): ChatMessage {
  return {
    ...message,
    ...(messageMeta?.timestamp !== undefined ? { timestamp: messageMeta.timestamp } : {}),
    ...(messageMeta?.completedAt !== undefined ? { completedAt: messageMeta.completedAt } : {}),
    ...(messageMeta?.durationMs !== undefined ? { durationMs: messageMeta.durationMs } : {}),
    ...(messageMeta?.waitMs !== undefined ? { waitMs: messageMeta.waitMs } : {}),
    ...(messageMeta?.timingSource !== undefined ? { timingSource: messageMeta.timingSource } : {}),
    ...(messageMeta?.turnStatus !== undefined ? { turnStatus: messageMeta.turnStatus } : {}),
    ...(messageMeta?.requestMetrics !== undefined ? { requestMetrics: messageMeta.requestMetrics } : {}),
    blocks: blockMeta ? message.blocks.map((block) => updateBlockMeta(block, blockMeta)) : message.blocks,
  };
}

function applyMessagePatch(message: ChatMessage, patch: MessagePatch): ChatMessage {
  if (message.id !== patch.messageId) return message;
  switch (patch.kind) {
    case 'block_text_delta': return appendBlockText(message, patch);
    case 'tool_upsert': return upsertTool(message, patch);
    case 'plan_update': return updatePlan(message, patch);
    case 'message_meta_update': return updateMessageMeta(message, patch);
    case 'compaction_usage': {
      if (!message.compaction) return message;
      const compaction = { ...message.compaction, tokensAfter: patch.tokensAfter };
      delete compaction.estimated;
      return { ...message, compaction };
    }
  }
}

function updateRunningState(prev: SessionSnapshot, patch: Extract<SessionDeltaPatch, { kind: 'running_state' }>): SessionSnapshot {
  return {
    ...prev,
    isRunning: patch.isRunning,
    lastError: patch.lastError !== undefined ? patch.lastError : prev.lastError,
    turnStartedAt:
      patch.turnStartedAt !== undefined
        ? patch.turnStartedAt
        : patch.isRunning
          ? (prev.turnStartedAt ?? null)
          : null,
  };
}

function updateSessionMeta(prev: SessionSnapshot, patch: Extract<SessionDeltaPatch, { kind: 'metadata_update' }>): SessionSnapshot {
  return {
    ...prev,
    title: patch.title ?? prev.title,
    configOptions: patch.configOptions ?? prev.configOptions,
    modes: patch.modes ?? prev.modes,
    availableCommands: patch.availableCommands ?? prev.availableCommands,
  };
}

function appendMessage(prev: SessionSnapshot, message: ChatMessage): SessionSnapshot {
  if (prev.messages.some((item) => item.id === message.id)) return prev;
  return {
    ...prev,
    messages: [...prev.messages, message],
    totalMessages: (typeof prev.totalMessages === 'number' ? prev.totalMessages : prev.messages.length) + 1,
  };
}

export function markBackgroundTasksUnknown(session: SessionSnapshot | null): SessionSnapshot | null {
  if (!session?.backgroundTasks?.some(task => task.status === 'running')) return session;
  return {
    ...session,
    backgroundTasks: session.backgroundTasks.map(task => task.status === 'running' ? { ...task, status: 'unknown' } : task),
  };
}

export function applyDeltaToSnapshot(prev: SessionSnapshot, patch: SessionDeltaPatch): SessionSnapshot {
  if ('messageId' in patch) {
    return { ...prev, messages: prev.messages.map((message) => applyMessagePatch(message, patch)) };
  }
  switch (patch.kind) {
    case 'message_append': return appendMessage(prev, patch.message);
    case 'background_tasks_update': return { ...prev, backgroundTasks: patch.backgroundTasks };
    case 'subagents_update': return { ...prev, subagents: patch.subagents };
    case 'usage_update': return { ...prev, usage: patch.usage };
    case 'compaction_state': return { ...prev, isCompacting: patch.isCompacting };
    case 'running_state': return updateRunningState(prev, patch);
    case 'metadata_update': return updateSessionMeta(prev, patch);
  }
}
