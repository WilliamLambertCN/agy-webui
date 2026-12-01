import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  method: string;
}

export interface AcpServerRequestEvent {
  id: string | number;
  method: string;
  params: Record<string, unknown>;
  respond: (result: unknown) => void;
  reject: (code: number, message: string) => void;
}

export interface AcpClientOptions {
  agyBin: string;
  processPerSession?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientVersion?: string;
}

export class AcpClient extends EventEmitter {
  private readonly options: AcpClientOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;
  private connected = false;
  private serverName = 'Antigravity ACP Server';
  private serverVersion = 'unknown';
  private restartAttempt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private startPromise: Promise<void> | null = null;
  private stderrTail: string[] = [];

  constructor(options: AcpClientOptions) {
    super();
    this.options = options;
  }

  getStatus(): { connected: boolean; serverName: string; version: string; stderrTail: string[] } {
    return {
      connected: this.connected,
      serverName: this.serverName,
      version: this.serverVersion,
      stderrTail: this.stderrTail.slice(-10),
    };
  }

  async ensureStarted(): Promise<void> {
    if (this.connected && this.proc && !this.proc.killed) return;
    if (this.startPromise) return this.startPromise;
    const current = this.spawnAndInitialize().finally(() => {
      if (this.startPromise === current) {
        this.startPromise = null;
      }
    });
    this.startPromise = current;
    return current;
  }

  /**
   * Cleanly restarts the underlying `agy acp` process without emitting disconnect errors.
   * Used only when all sessions are idle and the user explicitly requests a fresh sync from disk
   * (e.g. after external turns written by a separate local `agy` CLI terminal).
   */
  async recycle(): Promise<void> {
    if (this.disposed) throw new Error('ACP client disposed');
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.connected = false;
    this.rejectAllPending(new Error('ACP client recycling'));
    this.cleanupProcess();
    const current = this.spawnAndInitialize().finally(() => {
      if (this.startPromise === current) {
        this.startPromise = null;
      }
    });
    this.startPromise = current;
    return current;
  }

  private async spawnAndInitialize(): Promise<void> {
    if (this.disposed) throw new Error('ACP client disposed');
    this.cleanupProcess();

    const args = ['acp'];
    if (this.options.processPerSession) {
      args.push('--process-per-session');
    }

    const child = spawn(this.options.agyBin, args, {
      cwd: this.options.cwd || process.cwd(),
      env: this.options.env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc = child;
    this.stderrTail = [];

    child.stdin.on('error', (err) => {
      if (this.proc !== child) return;
      this.stderrTail.push(`[stdin error] ${err.message}`);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (this.proc !== child) return;
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrTail.push(trimmed);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on('line', (line) => {
      if (this.proc !== child) return;
      this.handleStdoutLine(line);
    });

    child.on('error', (err) => {
      if (this.proc !== child) return;
      this.connected = false;
      this.rejectAllPending(new Error(`Failed to launch ${this.options.agyBin}: ${err.message}`));
      this.emitStatus(err.message);
      this.scheduleRestart();
    });

    child.on('exit', (code, signal) => {
      if (this.proc !== child) return;
      const wasConnected = this.connected;
      this.connected = false;
      const reason = `agy acp exited (code=${code}, signal=${signal})`;
      this.rejectAllPending(new Error(reason));
      this.emitStatus(wasConnected ? reason : undefined);
      this.scheduleRestart();
    });

    try {
      const initResp = (await this.sendRawRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: {
            name: 'agy-webui',
            version: this.options.clientVersion || '0.1.0',
          },
        },
        30_000
      )) as {
        agentInfo?: { name?: string; version?: string };
      };

      if (this.proc !== child) {
        throw new Error('ACP process replaced during initialization');
      }

      this.serverName = initResp?.agentInfo?.name || 'Antigravity ACP Server';
      this.serverVersion = initResp?.agentInfo?.version || 'unknown';
      this.connected = true;
      this.restartAttempt = 0;
      this.emitStatus();
    } catch (err) {
      if (this.proc === child) {
        this.connected = false;
        this.cleanupProcess();
        this.emitStatus(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }

  private emitStatus(error?: string): void {
    this.emit('status', {
      connected: this.connected,
      serverName: this.serverName,
      version: this.serverVersion,
      error,
    });
  }

  private scheduleRestart(): void {
    if (this.disposed || this.restartTimer) return;
    const delayMs = Math.min(1000 * 2 ** this.restartAttempt, 10_000);
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed) return;
      this.ensureStarted().catch(() => {
        // Error already surfaced via status event
      });
    }, delayMs);
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our outgoing request
    if (hasId && !hasMethod) {
      const idNum = Number(msg.id);
      const pending = this.pending.get(idNum);
      if (!pending) return;
      this.pending.delete(idNum);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string; data?: unknown };
        const detail = errObj.message || JSON.stringify(errObj);
        pending.reject(new Error(`ACP ${pending.method} error (${errObj.code ?? 'unknown'}): ${detail}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (e.g., session/request_permission)
    if (hasId && hasMethod) {
      const reqId = msg.id as string | number;
      const method = msg.method as string;
      const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
      let replied = false;
      const evt: AcpServerRequestEvent = {
        id: reqId,
        method,
        params,
        respond: (result: unknown) => {
          if (replied) return;
          replied = true;
          try {
            this.writeJson({ jsonrpc: '2.0', id: reqId, result });
          } catch {
            // Process may already have disconnected; ignore write failure
          }
        },
        reject: (code: number, message: string) => {
          if (replied) return;
          replied = true;
          try {
            this.writeJson({ jsonrpc: '2.0', id: reqId, error: { code, message } });
          } catch {
            // Process may already have disconnected; ignore write failure
          }
        },
      };

      if (this.listenerCount('serverRequest') > 0) {
        this.emit('serverRequest', evt);
      } else {
        evt.reject(-32601, `Method not handled: ${method}`);
      }
      return;
    }

    // Server notification (e.g., session/update)
    if (!hasId && hasMethod) {
      this.emit('notification', {
        method: msg.method as string,
        params: (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>,
      });
    }
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('ACP stdin is not writable');
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private sendRawRequest(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const entry: PendingRpc = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`ACP request timeout (${timeoutMs}ms): ${method}`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this.writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = 60_000
  ): Promise<T> {
    await this.ensureStarted();
    return (await this.sendRawRequest(method, params, timeoutMs)) as T;
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.ensureStarted();
    this.writeJson({ jsonrpc: '2.0', method, params });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, item] of this.pending.entries()) {
      if (item.timer) clearTimeout(item.timer);
      item.reject(err);
      this.pending.delete(id);
    }
  }

  private cleanupProcess(): void {
    if (this.rl) {
      this.rl.removeAllListeners();
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      this.proc.removeAllListeners();
      this.proc.stdin.removeAllListeners();
      this.proc.stderr.removeAllListeners();
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.rejectAllPending(new Error('ACP client shutting down'));
    this.cleanupProcess();
    this.connected = false;
  }
}
