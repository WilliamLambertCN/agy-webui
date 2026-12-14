import type { BackgroundCommandTask } from '@shared/background-task';
import type { PlanEntry, SessionSnapshot, ToolCallItem } from '@shared/protocol';

export interface SessionActivitySummary {
  commands: BackgroundCommandTask[] | null;
  dispatches: ToolCallItem[];
  plan: PlanEntry[];
  planState: 'current' | 'latest' | 'unreported' | 'unknown';
  completed: number;
  hasMoreMessages: boolean;
}

function resolvePlanState(session: SessionSnapshot, planIndex: number): SessionActivitySummary['planState'] {
  if (!session.isRunning) return 'latest';
  const start = Date.parse(session.turnStartedAt ?? '');
  const promptIndex = session.messages.findIndex((message) =>
    message.role === 'user' && Date.parse(message.timestamp ?? '') === start
  );
  if (planIndex < 0) return session.hasMoreMessages && promptIndex < 0 ? 'unknown' : 'unreported';
  if (planIndex < promptIndex) return 'unreported';
  return classifyReportedPlan(session.messages, planIndex, start);
}

function classifyReportedPlan(messages: SessionSnapshot['messages'], planIndex: number, start: number): SessionActivitySummary['planState'] {
  const message = messages[planIndex];
  const timestamp = Date.parse(message.timestamp ?? '');
  if (timestamp < start) return 'unreported';
  if (message.timingSource && message.timingSource !== 'live') return 'unknown';
  const finished = messages.some((item, index) =>
    index >= planIndex && item.role === 'assistant' && (item.turnStatus || item.completedAt)
  );
  if (finished) return 'unknown';
  return timestamp >= start ? 'current' : 'unknown';
}

function nativeCommands({ sessionId, backgroundTasks }: SessionSnapshot): BackgroundCommandTask[] | null {
  if (!backgroundTasks) return null;
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const task of backgroundTasks) {
    if (ids.has(task.taskId)) duplicates.add(task.taskId);
    ids.add(task.taskId);
  }
  return backgroundTasks.filter(task =>
    task.sessionId === sessionId && task.taskId?.startsWith(sessionId) &&
    /^\/task-(0|[1-9]\d*)$/.test(task.taskId.slice(sessionId.length)) && !duplicates.has(task.taskId)
  );
}

export function summarizeSessionActivity(session: SessionSnapshot): SessionActivitySummary {
  const dispatches: ToolCallItem[] = [];
  let planIndex = -1;
  let entries: PlanEntry[] = [];
  for (const [index, message] of session.messages.entries()) {
    if (message.role !== 'assistant') continue;
    for (const block of message.blocks) {
      if (block.kind === 'plan') {
        planIndex = index;
        entries = block.entries;
      }
      if (block.kind !== 'tool') continue;
      if (block.tool.name === 'invoke_subagent') dispatches.push(block.tool);
    }
  }
  const planState = resolvePlanState(session, planIndex);
  const plan = planState === 'current' || planState === 'latest' ? entries : [];
  return {
    commands: nativeCommands(session),
    dispatches: dispatches.reverse(),
    plan,
    planState,
    completed: plan.filter((entry) => ['completed', 'done'].includes(entry.status.toLowerCase())).length,
    hasMoreMessages: Boolean(session.hasMoreMessages),
  };
}
