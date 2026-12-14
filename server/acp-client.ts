import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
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
  observerDirectory?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientVersion?: string;
}

export interface AcpConnectionIdentity {
  readonly name?: string;
  readonly version?: string;
  readonly protocolVersion?: number;
  readonly processPerSession: boolean;
}

export class AcpClient extends EventEmitter {
  private readonly options: AcpClientOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pendingStopProc: ChildProcessWithoutNullStreams | null = null;
  private pendingStopPidAliveProbe?: (pid: number) => boolean;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;
  private maintenancePaused = false;
  private connected = false;
  private serverName = 'Antigravity ACP Server';
  private serverVersion = 'unknown';
  private connectionIdentity?: AcpConnectionIdentity;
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

  getConnectionIdentity(): AcpConnectionIdentity | undefined {
    return this.connected ? this.connectionIdentity : undefined;
  }

  async ensureStarted(): Promise<void> {
    if (this.maintenancePaused) {
      throw new Error('ACP client is paused during CLI update');
    }
    if (this.isPendingStopProcAlive()) {
      throw new Error('旧 agy acp 进程尚未确认退出，已阻止拉起重复进程');
    }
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

  private isPendingStopProcAlive(isPidAliveOverride?: (pid: number) => boolean): boolean {
    const child = this.pendingStopProc;
    if (!child) return false;
    const probe =
      isPidAliveOverride ??
      this.pendingStopPidAliveProbe ??
      ((pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
    const exited = child.exitCode !== null || child.signalCode !== null;
    const pidAlive = child.pid ? probe(child.pid) : false;
    if (exited && !pidAlive) {
      this.pendingStopProc = null;
      this.pendingStopPidAliveProbe = undefined;
      return false;
    }
    return !exited || pidAlive;
  }

  /**
   * Temporarily stops the `agy acp` subprocess without disposing the client so `agy update`
   * can safely replace `agy.exe` on Windows without hitting a running-binary file lock.
   * Retains `pendingStopProc` if exit cannot be confirmed so retries and resume never lose
   * track of a still-alive old process (R11-06).
   */
  async stopForMaintenance(options?: {
    graceTimeoutMs?: number;
    forceKillTimeoutMs?: number;
    forceKillTree?: (pid: number) => Promise<void>;
    isPidAlive?: (pid: number) => boolean;
  }): Promise<void> {
    const graceTimeoutMs = options?.graceTimeoutMs ?? 1500;
    const forceKillTimeoutMs = options?.forceKillTimeoutMs ?? 2000;
    const forceKillTree =
      options?.forceKillTree ??
      ((pid: number) =>
        new Promise<void>((resolve) => {
          execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }, () =>
            resolve()
          );
        }));
    const isPidAlive =
      options?.isPidAlive ??
      ((pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });

    this.maintenancePaused = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.connected = false;
    this.rejectAllPending(new Error('ACP client paused for CLI update'));
    const child = this.proc ?? this.pendingStopProc;
    this.proc = null;
    if (child) {
      this.pendingStopProc = child;
      this.pendingStopPidAliveProbe = options?.isPidAlive;
    }
    if (this.rl) {
      this.rl.removeAllListeners();
      this.rl.close();
      this.rl = null;
    }
    let exitWait: Promise<void> = Promise.resolve();
    if (child) {
      this.detachProcessStreams(child);
      const clearIfMatching = () => {
        if (this.pendingStopProc === child) {
          this.pendingStopProc = null;
          this.pendingStopPidAliveProbe = undefined;
        }
      };
      const alreadyExited =
        (child.exitCode !== null || child.signalCode !== null) && !(child.pid ? isPidAlive(child.pid) : false);
      if (alreadyExited) {
        clearIfMatching();
      } else {
        let exited = child.exitCode !== null || child.signalCode !== null;
        child.once('exit', () => {
          exited = true;
          clearIfMatching();
        });
        const waitForExit = (ms: number) =>
          new Promise<boolean>((resolve) => {
            if (exited || child.exitCode !== null || child.signalCode !== null) {
              resolve(true);
              return;
            }
            const onExit = () => {
              clearTimeout(timer);
              resolve(true);
            };
            const timer = setTimeout(() => {
              child.off('exit', onExit);
              resolve(exited || child.exitCode !== null || child.signalCode !== null);
            }, ms);
            child.once('exit', onExit);
          });
        try {
          child.kill();
        } catch {
          // ignore
        }
        exitWait = (async () => {
          const stopped = await waitForExit(graceTimeoutMs);
          if (!stopped || (child.pid ? isPidAlive(child.pid) : false)) {
            if (process.platform === 'win32' && child.pid) {
              await forceKillTree(child.pid);
            }
            try {
              child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
            } catch {
              // ignore
            }
            const stoppedAfterKill = await waitForExit(forceKillTimeoutMs);
            const stillAliveByPid = child.pid ? isPidAlive(child.pid) : false;
            if ((!stoppedAfterKill && child.exitCode === null && child.signalCode === null) || stillAliveByPid) {
              throw new Error(
                '无法确认旧 agy acp 进程已完全退出，为避免文件锁冲突已中止本次 CLI 更新，请稍后重试'
              );
            }
          }
          clearIfMatching();
        })();
      }
    }
    // Emit status without error string so frontend shows neutral maintenance state instead of a red error banner
    this.emitStatus();
    await exitWait;
  }

  /**
   * Resumes `agy acp` after maintenance (e.g. CLI update) and refreshes detected CLI version.
   * Clears `maintenancePaused` immediately (maintenance has ended) while continuing to guard
   * against spawning a duplicate `agy acp` until any lingering `pendingStopProc` exits (R11-06, R12-05).
   */
  async resumeAfterMaintenance(): Promise<void> {
    this.maintenancePaused = false;
    if (this.isPendingStopProcAlive()) {
      throw new Error('旧 agy acp 进程尚未确认退出，已阻止拉起重复进程，请先等待旧进程退出或手动清理后重试');
    }
    if (this.disposed) return;
    await this.ensureStarted();
  }

  /**
   * Cleanly restarts the underlying `agy acp` process without emitting disconnect errors.
   * Used only when all sessions are idle and the user explicitly requests a fresh sync from disk
   * (e.g. after external turns written by a separate local `agy` CLI terminal).
   */
  async recycle(): Promise<void> {
    if (this.disposed) throw new Error('ACP client disposed');
    if (this.maintenancePaused) throw new Error('ACP client is paused during CLI update');
    if (this.isPendingStopProcAlive()) {
      throw new Error('旧 agy acp 进程尚未确认退出，已阻止拉起重复进程');
    }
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
    if (this.maintenancePaused) throw new Error('ACP client is paused during CLI update');
    if (this.isPendingStopProcAlive()) {
      throw new Error('旧 agy acp 进程尚未确认退出，已阻止拉起重复进程');
    }
    this.cleanupProcess();

    const args = ['acp'];
    if (this.options.observerDirectory) args.push('--add-dir', this.options.observerDirectory);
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
    this.emit('processStarted');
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

    await this.initializeConnection(child);
  }

  private async initializeConnection(child: ChildProcessWithoutNullStreams): Promise<void> {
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
        protocolVersion?: number;
        agentInfo?: { name?: string; version?: string };
      };

      if (this.proc !== child) {
        throw new Error('ACP process replaced during initialization');
      }

      this.connectionIdentity = {
        name: initResp?.agentInfo?.name,
        version: initResp?.agentInfo?.version,
        protocolVersion: initResp?.protocolVersion,
        processPerSession: Boolean(this.options.processPerSession),
      };
      this.serverName = this.connectionIdentity.name || 'Antigravity ACP Server';
      this.serverVersion = this.connectionIdentity.version || 'unknown';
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
    if (this.disposed || this.maintenancePaused || this.isPendingStopProcAlive() || this.restartTimer) return;
    const delayMs = Math.min(1000 * 2 ** this.restartAttempt, 10_000);
    this.restartAttempt += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed || this.maintenancePaused || this.isPendingStopProcAlive()) return;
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

  private assertSubagentConnection(source: AcpConnectionIdentity) {
    if (this.maintenancePaused || this.disposed || source.processPerSession || this.proc?.killed || this.getConnectionIdentity() !== source) {
      throw new Error('子会话连接已变化');
    }
  }

  promptSubagent(source: AcpConnectionIdentity, sessionId: string, text: string) {
    this.assertSubagentConnection(source);
    const params = { sessionId, prompt: [{ type: 'text', text }] };
    return this.sendRawRequest('session/prompt', params, 0) as Promise<{ stopReason?: string }>;
  }

  cancelSubagent(source: AcpConnectionIdentity, sessionId: string) {
    this.assertSubagentConnection(source);
    this.writeJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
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

  private detachProcessStreams(child: ChildProcessWithoutNullStreams): void {
    child.removeAllListeners();
    child.stdin.removeAllListeners();
    child.stderr.removeAllListeners();
    // Re-attach no-op error listeners so teardown EPIPE/ESRCH events can never crash the host process
    child.on('error', () => {});
    child.stdin.on('error', () => {});
  }

  private cleanupProcess(): void {
    if (this.rl) {
      this.rl.removeAllListeners();
      this.rl.close();
      this.rl = null;
    }
    if (this.proc) {
      this.detachProcessStreams(this.proc);
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    if (this.pendingStopProc) {
      this.detachProcessStreams(this.pendingStopProc);
      try {
        this.pendingStopProc.kill();
      } catch {
        // ignore
      }
      this.pendingStopProc = null;
      this.pendingStopPidAliveProbe = undefined;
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
