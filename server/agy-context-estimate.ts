import { realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import type { AcpConnectionIdentity } from './acp-client.js';
import { SESSION_UUID_RE } from './compaction-history.js';

export interface AgySnapshotRequest {
  source?: AcpConnectionIdentity;
  conversationsDir: string;
  sessionId: string;
}

export interface AgyEstimateRequest extends AgySnapshotRequest {
  checkpointStep: number;
}

export interface AgyContextEstimate {
  estimated: true;
  step: number;
  used: number;
  size: number;
  percentage: number;
}

export interface AgyEstimateDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...parameters: (string | number)[]): Record<string, unknown> | undefined;
    iterate?(...parameters: (string | number)[]): Iterable<Record<string, unknown>>;
  };
  close(): void;
}

export type OpenAgyEstimateDatabase = (
  filename: string, options: { readOnly: true },
) => AgyEstimateDatabase | Promise<AgyEstimateDatabase>;

const MAX_COUNT = 0x7fffffff;
const CHAT_MESSAGES = 7;
const CHECKPOINT = 23;
const DONE = 3;

function requireData(valid: unknown): asserts valid {
  if (!valid) throw new Error('Unsupported AGY context data');
}

class WireReader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  varint(): number {
    let value = 0;
    for (let shift = 0; shift <= 63; shift += 7) {
      const byte = this.bytes[this.offset++];
      requireData(byte !== undefined && (shift < 63 || byte <= 1));
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid varint');
  }

  field(wire: number): number | Uint8Array | undefined {
    if (wire === 0) return this.varint();
    const length = wire === 2 ? this.varint() : ({ 1: 8, 5: 4 } as Record<number, number>)[wire];
    requireData(length <= this.remaining);
    this.offset += length;
    if (wire === 2) return this.bytes.subarray(this.offset - length, this.offset);
    return undefined;
  }
}

type Field = number | Uint8Array | undefined;

export function isAgyCount(value: unknown, maximum = MAX_COUNT): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function count(value: unknown, maximum = MAX_COUNT): number {
  requireData(isAgyCount(value, maximum));
  return value;
}

function bytes(value: unknown): Uint8Array {
  requireData(value instanceof Uint8Array);
  return value;
}

export class Message {
  private readonly fields = new Map<number, Field[]>();

  constructor(blob: unknown) {
    const reader = new WireReader(bytes(blob));
    while (reader.remaining) {
      const key = reader.varint();
      requireData(key >= 8 && key <= 0xffffffff);
      const tag = key >>> 3;
      const values = this.fields.get(tag) ?? [];
      values.push(reader.field(key & 7));
      this.fields.set(tag, values);
    }
  }

  values(tag: number): Field[] {
    return this.fields.get(tag) ?? [];
  }

  hasExactlyOnce(...tags: number[]): boolean {
    return this.fields.size === tags.length && tags.every(tag => this.values(tag).length === 1);
  }

  number(tag: number, maximum = MAX_COUNT): number {
    const values = this.values(tag);
    if (!values.length) return 0;
    requireData(values.length === 1);
    return count(values[0], maximum);
  }

  child(tag: number): Message {
    const values = this.values(tag);
    requireData(values.length === 1);
    return new Message(values[0]);
  }

  lengthOf(...tags: number[]): number {
    let size = 0;
    for (const tag of tags) {
      for (const value of this.values(tag)) size += bytes(value).length;
    }
    return size;
  }
}

function summaryTokens(checkpoint: Message, metadata: Message): number {
  if (!checkpoint.number(16) && !checkpoint.number(17)) {
    const retries = metadata.values(28);
    for (let i = retries.length - 1; i >= 0; i--) {
      const retry = new Message(retries[i]);
      if (!retry.values(2).length) continue;
      const usage = retry.child(2);
      const response = usage.number(10) || Math.max(0, usage.number(3) - usage.number(9));
      if (response) return response;
      break;
    }
  }
  return Math.floor(checkpoint.lengthOf(4, 5, 6) / 4);
}

function carriedTokens(checkpoint: Message): number {
  const requests = checkpoint.values(30);
  let size = requests.length ? 0 : checkpoint.lengthOf(19);
  for (const request of requests) size += new Message(request).lengthOf(1);
  for (const artifact of checkpoint.values(14)) size += new Message(artifact).lengthOf(1, 3);
  for (const snapshot of checkpoint.values(20)) {
    const agent = new Message(snapshot);
    if (agent.values(4).length) size += agent.child(4).lengthOf(1, 2);
    if (agent.values(5).length) size += agent.child(5).lengthOf(1, 2, 3);
  }
  for (const task of checkpoint.values(21)) size += new Message(task).lengthOf(1, 2, 3, 4, 7);
  return Math.floor(size / 4);
}

function checkpointTokens(blob: unknown): number {
  const step = new Message(blob);
  requireData(step.number(1) === CHECKPOINT && step.number(4) === DONE);
  const checkpoint = step.child(30);
  requireData(!checkpoint.number(9) && checkpoint.lengthOf(4, 5, 6) > 0);
  const tokens = summaryTokens(checkpoint, step.child(5)) + carriedTokens(checkpoint);
  requireData(tokens > 0);
  return tokens;
}

export function stepIndices(generator: Message): number[] {
  const indices: number[] = [];
  for (const value of generator.values(2)) {
    if (typeof value === 'number') indices.push(count(value));
    else {
      const reader = new WireReader(bytes(value));
      while (reader.remaining) indices.push(count(reader.varint()));
    }
  }
  return indices;
}

function modelUsage(message: Message, tag: number) {
  if (!message.values(tag).length) return undefined;
  const usage = message.child(tag);
  const input = Math.min(MAX_COUNT, usage.number(2) + usage.number(4) + usage.number(5));
  const output = usage.number(3);
  return input + output > 0 ? { input, output } : undefined;
}

interface TokenGroup {
  type: number;
  tokens: number;
}

function scaleGroups(groups: TokenGroup[], input: number): void {
  const total = BigInt(groups.reduce((sum, g) => sum + g.tokens, 0));
  requireData(total > 0n);
  const ranked = groups.map(group => {
    const product = BigInt(group.tokens) * BigInt(input);
    group.tokens = Number(product / total);
    return { group, remainder: product % total };
  });
  ranked.sort((a, b) => Number(b.remainder - a.remainder));
  const missing = input - groups.reduce((sum, g) => sum + g.tokens, 0);
  for (let i = 0; i < missing; i++) ranked[i].group.tokens++;
}

function contextOverhead(context: Message, input: number, output: number): number {
  const groups = context.child(3).values(1).map(value => {
    const group = new Message(value);
    return { type: group.number(2), tokens: group.number(4) };
  });
  requireData(groups.some(g => g.tokens > 0));
  if (input && groups.some(g => g.type !== CHAT_MESSAGES)) scaleGroups(groups, input);
  let overhead = 0;
  let chat = input ? output : 0;
  for (const group of groups) {
    if (group.type === CHAT_MESSAGES) chat += group.tokens;
    else overhead += group.tokens;
  }
  const previous = input ? Math.min(MAX_COUNT, input + output) : context.number(1);
  return overhead || (chat > 0 ? Math.max(0, previous - chat) : 0);
}

function generationUsage(db: AgyEstimateDatabase, indices: number[], chat: Message) {
  const latest = db.prepare('SELECT max(idx) AS idx FROM steps WHERE step_type = 15').get();
  const lookup = db.prepare(`SELECT idx, step_type, status, step_format,
    CASE WHEN step_type = 15 THEN metadata END AS metadata FROM steps WHERE idx = ?`);
  for (let i = indices.length - 1; i >= 0; i--) {
    const row = lookup.get(indices[i]);
    requireData(row && row.idx === indices[i] && row.step_format === 0);
    if (row.step_type !== 15) continue;
    requireData(row.idx === latest?.idx && row.status === DONE);
    const usage = row.metadata === null ? undefined : modelUsage(new Message(row.metadata), 9);
    return usage ?? modelUsage(chat, 4);
  }
  return undefined;
}

function readGeneration(db: AgyEstimateDatabase, step: number) {
  const row = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
  requireData(row);
  count(row.idx);
  const generator = new Message(row.data);
  const indices = stepIndices(generator);
  requireData(indices.every((value, i) => value < step && (i === 0 || value > indices[i - 1])));
  const chat = generator.child(1);
  const context = chat.child(9).child(10);
  const size = context.number(4);
  const usage = generationUsage(db, indices, chat);
  requireData(usage && size > 0 && context.number(1) > 0);
  return { size, overhead: contextOverhead(context, usage.input, usage.output) };
}

function estimateFromSnapshot(db: AgyEstimateDatabase, step: number): AgyContextEstimate {
  const row = db.prepare(`SELECT idx, step_type, status, step_format, step_payload FROM steps
    WHERE idx = ? AND idx = (SELECT max(idx) FROM steps)`).get(step);
  requireData(row && row.idx === step && row.step_type === CHECKPOINT && row.status === DONE && row.step_format === 0);
  const tokens = checkpointTokens(row.step_payload);
  const { size, overhead } = readGeneration(db, step);
  const used = Math.min(MAX_COUNT, overhead + tokens);
  return { estimated: true, step, used, size, percentage: Math.round(used * 1000 / size) / 10 };
}

function checkedDatabasePath(filename: string): string {
  const actual = realpathSync(filename);
  requireData(path.relative(realpathSync(path.dirname(filename)), actual) === path.basename(filename));
  return actual;
}

function isDriverLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ERR_DLOPEN_FAILED'
    || ('tries' in error && Array.isArray(error.tries) && error.message.startsWith('Could not locate the bindings file'));
}

export function withNativeDriverWarning(open: OpenAgyEstimateDatabase): OpenAgyEstimateDatabase {
  let warned = false;
  return async (filename, options) => {
    try {
      return await open(filename, options);
    } catch (error) {
      if (!warned && isDriverLoadError(error)) {
        warned = true;
        console.warn('[AGY] 无法加载 better-sqlite3，上下文压缩估算暂不可用。请安装可选依赖并允许运行其安装脚本，或使用内置 SQLite 的 Node.js 版本。');
      }
      throw error;
    }
  };
}

const openNativeDatabase = withNativeDriverWarning(async (filename, options) => {
  const { default: Database } = await import('better-sqlite3');
  return new Database(checkedDatabasePath(filename), { readonly: options.readOnly, fileMustExist: true, timeout: 0 });
});

const openNodeDatabase: OpenAgyEstimateDatabase = async (filename, options) => {
  if (!isBuiltin('node:sqlite')) return openNativeDatabase(filename, options);
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(checkedDatabasePath(filename), options);
};

export async function readAgySnapshot<T>(
  { source, sessionId, conversationsDir }: AgySnapshotRequest,
  read: (db: AgyEstimateDatabase) => T | Promise<T>,
  openReadOnly: OpenAgyEstimateDatabase = openNodeDatabase,
): Promise<T | undefined> {
  if (source?.name !== 'Antigravity ACP Server' || source.version !== '1.5.30') return undefined;
  if (source.protocolVersion !== 1 || source.processPerSession !== false || !SESSION_UUID_RE.test(sessionId)) return undefined;
  try {
    const db = await openReadOnly(path.join(conversationsDir, `${sessionId}.db`), { readOnly: true });
    try {
      db.exec('PRAGMA query_only = ON; BEGIN');
      const meta = db.prepare('SELECT cascade_id FROM trajectory_meta WHERE (SELECT count(*) FROM trajectory_meta) = 1').get();
      requireData(meta?.cascade_id === sessionId);
      return await read(db);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

export async function readAgyContextEstimate(
  request: AgyEstimateRequest, openReadOnly?: OpenAgyEstimateDatabase,
): Promise<AgyContextEstimate | undefined> {
  const { checkpointStep } = request;
  if (!isAgyCount(checkpointStep)) return undefined;
  return readAgySnapshot(request, db => estimateFromSnapshot(db, checkpointStep), openReadOnly);
}
