import { createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import type { SubagentObservation } from '../shared/protocol.js';
export type { SubagentObservation } from '../shared/protocol.js';

const hookNames = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop'] as const;
const stopReasons = [
  'NO_TOOL_CALL', 'MAX_INVOCATIONS', 'MAX_FORCED_INVOCATIONS', 'MAX_TOKEN_BUDGET_EXCEEDED',
  'ERROR', 'USER_CANCELED', 'TERMINAL_STEP_TYPE', 'TERMINAL_CUSTOM_HOOK', 'INJECTED_RESPONSE',
] as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const maxChildren = 1024;
const handlerName = 'subagent-observer-handler.mjs';

export interface SubagentEvent {
  conversationId: string;
  rootConversationId: string;
  hookEventName: (typeof hookNames)[number];
  terminationReason?: (typeof stopReasons)[number];
  fullyIdle?: boolean;
}

export interface SubagentObserverOptions {
  dataRoot: string;
  runtimeRoot: string;
  onChange?: (observation: SubagentObservation) => void;
  onError?: (stage: 'read' | 'write' | 'notify') => void;
}

export interface SubagentObserver {
  readonly additionalDirectory: string;
  envForAcp(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  list(rootConversationId: string): SubagentObservation[];
  rootOf(childId: string): string | undefined;
  markDisconnected(): void;
  forget(rootConversationId: string): void;
  close(): Promise<void>;
}

function conversationId(value: unknown): string | undefined {
  if (typeof value === 'string' && uuid.test(value)) return value.toLowerCase();
}

export function parseSubagentEvent(value: unknown): SubagentEvent | undefined {
  if (!value || typeof value !== 'object') return;
  const fields = value as Record<string, unknown>;
  const child = conversationId(fields.conversationId);
  const root = conversationId(fields.rootConversationId);
  const hookEventName = hookNames.find(name => name === fields.hookEventName);
  if (!child || !root || child === root || !hookEventName) return;
  const event: SubagentEvent = { conversationId: child, rootConversationId: root, hookEventName };
  if (hookEventName === 'Stop') {
    const reason = stopReasons.find(name => name === fields.terminationReason);
    if (reason) event.terminationReason = reason;
    if (typeof fields.fullyIdle === 'boolean') event.fullyIdle = fields.fullyIdle;
  }
  return event;
}

function hookCommand(): string {
  const node = process.execPath;
  if (process.platform !== 'win32') return `'${node.replaceAll("'", "'\\''")}' ${handlerName}`;
  if (/["%!\r\n]/.test(node)) throw new Error('Unsupported Node path for AGY hook');
  return `"${node}" ${handlerName}`;
}

async function privateDir(dir: string, allowed?: string[]): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Expected a dedicated observer directory');
  if (!allowed) return;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || !allowed.includes(entry.name)) {
      throw new Error('Unexpected item in AGY observer workspace');
    }
  }
}

async function atomicWrite(file: string, contents: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, contents, { flag: 'wx', mode: 0o600 });
  try {
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.unlink(tmp);
    throw error;
  }
}

async function installHooks(base: string, runtimeRoot: string): Promise<string> {
  const directory = path.join(base, 'workspace');
  const agents = path.join(directory, '.agents');
  const serverDir = import.meta.url.endsWith('.ts') ? path.join(runtimeRoot, 'server') : import.meta.dirname;
  const source = await fs.readFile(path.join(serverDir, handlerName), 'utf8');
  const hook = { type: 'command', command: hookCommand(), timeout: 2 };
  const hooks = Object.fromEntries(hookNames.map(name => [name, [hook]]));
  await privateDir(base);
  await privateDir(directory, ['.agents']);
  await privateDir(agents, ['hooks.json', handlerName]);
  await atomicWrite(path.join(agents, handlerName), source);
  await atomicWrite(path.join(agents, 'hooks.json'), JSON.stringify({ 'agy-webui-observer': hooks }));
  return directory;
}

function restored(value: unknown): SubagentObservation | undefined {
  const event = parseSubagentEvent(value);
  if (!event) return;
  const { observedAt, startedAt } = value as SubagentObservation;
  if (!Number.isSafeInteger(observedAt) || observedAt < 0) return;
  const status = event.hookEventName === 'Stop' ? 'stopped' : 'unknown';
  const row: SubagentObservation = { ...event, status, observedAt };
  if (startedAt !== undefined && Number.isSafeInteger(startedAt) && startedAt >= 0) row.startedAt = startedAt;
  return row;
}

async function readRegistry(file: string, options: SubagentObserverOptions) {
  const rows = new Map<string, SubagentObservation>();
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid observer file');
    const data: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!Array.isArray(data)) throw new Error('Invalid observer state');
    for (const item of data.slice(-maxChildren)) {
      const row = restored(item);
      if (row) rows.set(row.conversationId, row);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.('read');
  }
  return rows;
}

function decrypt(frame: Buffer, key: Buffer): SubagentEvent | undefined {
  if (frame.length <= 28) return;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12));
    decipher.setAuthTag(frame.subarray(12, 28));
    const data = Buffer.concat([decipher.update(frame.subarray(28)), decipher.final()]);
    return parseSubagentEvent(JSON.parse(data.toString('utf8')));
  } catch {
    return;
  }
}

function receive(socket: Socket, key: Buffer, register: (event: SubagentEvent) => void) {
  const timer = setTimeout(() => socket.destroy(), 1000);
  socket.once('close', () => clearTimeout(timer));
  socket.on('error', () => socket.destroy());
  const chunks: Buffer[] = [];
  socket.on('data', chunk => {
    if (socket.bytesRead > 1024) socket.destroy();
    else chunks.push(chunk);
  });
  socket.on('end', () => {
    const event = decrypt(Buffer.concat(chunks), key);
    if (event) register(event);
  });
}

export async function createSubagentObserver(options: SubagentObserverOptions): Promise<SubagentObserver> {
  const base = path.resolve(options.dataRoot, 'subagent-observer');
  const additionalDirectory = await installHooks(base, options.runtimeRoot);
  const stateFile = path.join(base, 'children.json');
  const rows = await readRegistry(stateFile, options);
  let pending = Promise.resolve();
  function save() {
    pending = pending.then(() => atomicWrite(stateFile, JSON.stringify([...rows.values()])))
      .catch(() => options.onError?.('write'));
  }
  function notify(row: SubagentObservation) {
    try {
      options.onChange?.({ ...row });
    } catch {
      options.onError?.('notify');
    }
  }
  function register(event: SubagentEvent) {
    const { conversationId: id, hookEventName } = event;
    const previous = rows.get(id);
    if (previous && previous.rootConversationId !== event.rootConversationId) return;
    if (previous && hookEventName === 'SessionStart') return;
    const observedAt = Date.now();
    const status = hookEventName === 'SessionStart' ? 'started' : hookEventName === 'Stop' ? 'stopped' : 'active';
    const row: SubagentObservation = { ...event, status, observedAt };
    const startedAt = status === 'started' ? observedAt : previous?.startedAt;
    if (startedAt !== undefined) row.startedAt = startedAt;
    rows.delete(id);
    rows.set(id, row);
    if (rows.size > maxChildren) rows.delete(rows.keys().next().value!);
    save();
    notify(row);
  }

  const key = randomBytes(32);
  const server = createServer(socket => receive(socket, key, register));
  server.maxConnections = 64;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing AGY observer address');
  const marker = `${address.port}:${key.toString('hex')}`;
  return {
    additionalDirectory,
    envForAcp: base => ({ ...base, AGY_WEBUI_OBSERVER_V1: marker }),
    rootOf: id => rows.get(id.toLowerCase())?.rootConversationId,
    list(root) {
      return [...rows.values()].filter(row => row.rootConversationId === root.toLowerCase()).map(row => ({ ...row }));
    },
    markDisconnected() {
      for (const row of rows.values()) {
        if (row.status !== 'started' && row.status !== 'active') continue;
        row.status = 'unknown';
        notify(row);
      }
    },
    forget(root) {
      for (const [id, row] of rows) {
        if (row.rootConversationId === root.toLowerCase()) rows.delete(id);
      }
      save();
    },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await pending;
    },
  };
}
