import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { BackgroundCommandTask } from '../shared/background-task.js';
import type { AcpConnectionIdentity } from './acp-client.js';
import {
  isAgyCount, Message, readAgySnapshot,
  type AgyEstimateDatabase, type AgySnapshotRequest, type OpenAgyEstimateDatabase,
} from './agy-context-estimate.js';
import { SESSION_UUID_RE } from './compaction-history.js';

export interface AgyLiveCommands {
  readonly source: AcpConnectionIdentity;
  readonly sessionId: string;
  readonly connectedAt: number;
  readonly activeToolCallIds: ReadonlySet<string>;
}

export interface AgyBackgroundTasksRequest extends AgySnapshotRequest {
  currentConnection?: () => AgyLiveCommands | undefined;
}

type NativeTask = Omit<BackgroundCommandTask, 'status'>;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const SCAN_SLICE_MS = 4;
const TOOL_STEP = 132;
const RUNNING = 2;
const FINISHED = 3;

function requireData(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid AGY background task');
}

function bytes(message: Message, tag: number): Uint8Array {
  const values = message.values(tag);
  requireData(values.length === 1 && values[0] instanceof Uint8Array);
  return values[0];
}

function text(message: Message, tag: number): string {
  const value = decoder.decode(bytes(message, tag));
  requireData(value.trim() && !value.includes('\0'));
  return value;
}

function timestamp(message: Message, tag: number): number {
  const time = message.child(tag);
  const seconds = time.number(1, 253_402_300_799);
  requireData(seconds > 0);
  return seconds * 1000 + Math.floor(time.number(2, 999_999_999) / 1_000_000);
}

function readExitCode(payload: Message, command: string): number | undefined {
  let result = payload;
  for (const tag of [140, 2, 3, 10, 3]) {
    if (!result.values(tag).length) return undefined;
    result = result.child(tag);
  }
  if (!result.values(3).length) return undefined;
  requireData(text(result, 1) === command);
  return result.number(3);
}

function readDetails(details: Message, call: Message, sessionId: string) {
  const taskId = text(details, 1);
  const suffix = taskId.slice(sessionId.length);
  requireData(taskId.startsWith(sessionId) && /^\/task-(0|[1-9]\d*)$/.test(suffix));
  requireData(isAgyCount(Number(suffix.slice(6))));
  const command = text(details, 4);
  const isDaemon = details.number(6, 1) === 1;
  const summary = details.values(7).length ? text(details, 7) : undefined;
  if (call.values(3).length) {
    const input = JSON.parse(text(call, 3));
    requireData(input.CommandLine === command && (input.IsDaemon ?? false) === isDaemon);
  }
  return { sessionId, taskId, command, isDaemon, summary, startedAt: timestamp(details, 8) };
}

function readTask(row: Record<string, unknown>, metadata: Message, details: Message, sessionId: string): NativeTask {
  const { status, step_format, step_payload } = row;
  requireData(step_format === 0 && (status === RUNNING || status === FINISHED));
  const call = metadata.child(4);
  const toolCallId = text(call, 1);
  requireData(SESSION_UUID_RE.test(toolCallId));
  if (metadata.values(20).length) requireData(text(metadata.child(20), 4) === sessionId);
  const task = readDetails(details, call, sessionId);
  const payload = new Message(step_payload);
  requireData(payload.number(1) === TOOL_STEP && payload.number(4) === status);
  requireData(Buffer.from(bytes(payload, 5)).equals(row.metadata as Uint8Array));
  requireData(Buffer.from(bytes(payload, 148)).equals(row.task_details as Uint8Array));
  const exitCode = readExitCode(payload, task.command);
  if (status === RUNNING) {
    requireData(!metadata.values(8).length && exitCode === undefined);
    return { ...task, toolCallId, nativeStatus: status };
  }
  const finishedAt = timestamp(metadata, 8);
  requireData(finishedAt >= task.startedAt);
  return { ...task, toolCallId, nativeStatus: status, finishedAt, ...(exitCode === undefined ? {} : { exitCode }) };
}

async function collectTasks(db: AgyEstimateDatabase, sessionId: string): Promise<NativeTask[]> {
  const steps = db.prepare(`SELECT idx, step_type, status, step_format, metadata,
    CASE WHEN length(task_details) > 0 THEN task_details END AS task_details,
    CASE WHEN step_type = 132 AND length(task_details) > 0 THEN step_payload END AS step_payload
    FROM steps WHERE metadata IS NOT NULL OR length(task_details) > 0 ORDER BY idx DESC`);
  requireData(steps.iterate);
  const tasks: NativeTask[] = [];
  const claims = new Map<string, number>();
  let yieldAt = performance.now() + SCAN_SLICE_MS;
  for (const row of steps.iterate()) {
    if (performance.now() >= yieldAt) {
      await yieldToEventLoop();
      yieldAt = performance.now() + SCAN_SLICE_MS;
    }
    requireData(isAgyCount(row.idx));
    const metadata = new Message(row.metadata);
    if (row.task_details === null && !metadata.values(4).length) continue;
    const call = metadata.child(4);
    const id = text(call, 1).toLowerCase();
    claims.set(id, (claims.get(id) ?? 0) + 1);
    if (row.task_details === null) continue;
    const details = new Message(row.task_details);
    const taskId = text(details, 1);
    claims.set(taskId, (claims.get(taskId) ?? 0) + 1);
    if (row.step_type !== TOOL_STEP || text(call, 2) !== 'run_command') continue;
    tasks.push(readTask(row, metadata, details, sessionId));
  }
  return tasks.filter(task => claims.get(task.taskId) === 1 && claims.get(task.toolCallId.toLowerCase()) === 1);
}

function taskStatus(task: NativeTask, live?: AgyLiveCommands): BackgroundCommandTask['status'] {
  if (task.nativeStatus === FINISHED) return 'finished';
  if (!live || live.sessionId !== task.sessionId || !live.activeToolCallIds.has(task.toolCallId)) return 'unknown';
  if (!Number.isSafeInteger(live.connectedAt) || live.connectedAt <= 0) return 'unknown';
  return live.connectedAt <= task.startedAt && task.startedAt <= Date.now() ? 'running' : 'unknown';
}

export async function readAgyBackgroundTasks(
  request: AgyBackgroundTasksRequest, openReadOnly?: OpenAgyEstimateDatabase,
): Promise<BackgroundCommandTask[] | undefined> {
  const { sessionId, source } = request;
  if (typeof sessionId !== 'string') return undefined;
  const tasks = await readAgySnapshot(request, db => collectTasks(db, sessionId), openReadOnly);
  if (!tasks) return undefined;
  const connection = request.currentConnection?.();
  const live = connection?.source === source ? connection : undefined;
  return tasks.map(task => ({ ...task, status: taskStatus(task, live) }));
}
