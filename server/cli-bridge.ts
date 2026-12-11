import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AcpConfigOption,
  AcpConfigOptionChoice,
  AcpModesState,
  CliCommandResult,
  QuotaBucket,
  QuotaGroup,
  UsageSummary,
} from '../shared/protocol.js';
import { readAgySettingsFile, type ServerConfig } from './config.js';

const execFileAsync = promisify(execFile);

const ALLOWED_CLI_INFO_COMMANDS = new Set([
  'usage',
  'credits',
  'permissions',
  'skills',
  'agents',
  'plugin',
  'hooks',
  'changelog',
  'help',
]);

const INFO_COMMAND_TTL_MS: Record<string, number> = {
  usage: 5 * 60 * 1000,
  credits: 5 * 60 * 1000,
  changelog: 30 * 60 * 1000,
  help: 30 * 60 * 1000,
  permissions: 0, // Instant local file read (<2ms)
  skills: 5 * 60 * 1000,
  agents: 5 * 60 * 1000,
  plugin: 5 * 60 * 1000,
  hooks: 5 * 60 * 1000,
};

const QUOTA_MANUAL_COOLDOWN_MS = 60_000;

export class CliBridge {
  private readonly config: ServerConfig;
  private cachedVersion: string | null = null;
  private cachedUsage: { value: UsageSummary; expiresAt: number } | null = null;
  private cachedCredits: {
    value: { remaining: number; upgradeUri?: string } | undefined;
    error?: string;
    fetchedAt: number;
    expiresAt: number;
    isError?: boolean;
  } | null = null;
  private lastUsageAttemptAt = 0;
  private inFlightUsage: Promise<UsageSummary> | null = null;
  private inFlightUsageIncludesCredits = false;
  private inFlightCredits: Promise<{
    ok: boolean;
    value: { remaining: number; upgradeUri?: string } | undefined;
    error?: string;
  }> | null = null;
  private readonly infoCache = new Map<string, { value: CliCommandResult; fetchedAt: number; expiresAt: number }>();
  private readonly inFlightInfo = new Map<string, Promise<CliCommandResult>>();
  private cachedModelOptions: AcpConfigOptionChoice[] | null = null;
  private inFlightModels: Promise<AcpConfigOptionChoice[]> | null = null;
  private cachedConversationSizes: { value: Map<string, string>; expiresAt: number } | null = null;
  private inFlightConversationSizes: Promise<Map<string, string>> | null = null;
  private maintenanceBlocked = false;
  private readonly activeChildPromises = new Set<Promise<void>>();

  constructor(config: ServerConfig) {
    this.config = config;
  }

  setMaintenanceBlocked(blocked: boolean): void {
    this.maintenanceBlocked = blocked;
  }

  hasActiveChildProcesses(): boolean {
    return (
      this.activeChildPromises.size > 0 ||
      this.inFlightModels !== null ||
      this.inFlightConversationSizes !== null ||
      this.inFlightInfo.size > 0
    );
  }

  /**
   * Waits up to `timeoutMs` for all in-flight CLI subprocess queries to exit before `agy update`
   * runs, preventing Windows binary file-lock conflicts (R01-12).
   */
  async waitForIdle(timeoutMs = 15_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.hasActiveChildProcesses()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const pending: Array<Promise<unknown>> = [
        ...this.activeChildPromises,
        ...this.inFlightInfo.values(),
      ];
      if (this.inFlightModels) pending.push(this.inFlightModels);
      if (this.inFlightConversationSizes) pending.push(this.inFlightConversationSizes);
      if (pending.length === 0) return true;
      let timer: NodeJS.Timeout | undefined;
      const settledInTime = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settledInTime) return false;
    }
    return true;
  }

  private execAgy(
    args: string[],
    options: { timeout: number; maxBuffer?: number }
  ): Promise<{ stdout: string; stderr: string }> {
    if (this.maintenanceBlocked) {
      return Promise.reject(new Error('正在更新 Antigravity CLI，已暂停 CLI 查询'));
    }
    const task = execFileAsync(this.config.agyBin, args, {
      ...options,
      windowsHide: true,
      encoding: 'utf8',
      env: this.config.childEnv,
    });
    const tracker = task.then(
      () => undefined,
      () => undefined
    );
    this.activeChildPromises.add(tracker);
    void tracker.finally(() => {
      this.activeChildPromises.delete(tracker);
    });
    return task;
  }

  clearVersionCache(): void {
    this.cachedVersion = null;
  }

  async getVersion(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedVersion) return this.cachedVersion;
    try {
      const { stdout } = await this.execAgy(['--version'], { timeout: 10_000 });
      const ver = stdout.trim();
      if (ver) this.cachedVersion = ver;
      return ver || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async prewarmModels(): Promise<AcpConfigOptionChoice[]> {
    if (this.cachedModelOptions) return this.cachedModelOptions;
    if (this.inFlightModels) return this.inFlightModels;

    this.inFlightModels = this.execAgy(['models'], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    })
      .then(({ stdout }) => {
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) this.cachedModelOptions = parsed;
        return parsed;
      })
      .catch(() => [])
      .finally(() => {
        this.inFlightModels = null;
      });

    return this.inFlightModels;
  }

  async previewConversationDeletion(sessionId: string): Promise<string> {
    const { stdout } = await this.execAgy(['conversations', 'clean', '--dry-run', sessionId], { timeout: 10_000 }).catch((error: unknown) => {
      throw new Error('CLI 无法预览此会话的删除；未删除任何内容', { cause: error });
    });
    const matches = parseConversationsListSizes(stdout);
    const size = matches.get(sessionId);
    if (matches.size !== 1 || !size || !/^Matched 1 conversation\(s\) to delete/m.test(stdout)) {
      throw new Error('CLI 未能确认只匹配这一条会话');
    }
    return size;
  }

  async deleteConversation(sessionId: string): Promise<void> {
    const { stdout } = await this.execAgy(['conversations', 'clean', '--yes', sessionId], { timeout: 15_000 }).catch((error: unknown) => {
      throw new Error('CLI 未能删除此会话，请检查目标是否仍被其他终端打开；未自动重试', { cause: error });
    });
    this.cachedConversationSizes = null;
    if (!/^Deleted 1 conversation\(s\),/m.test(stdout)) throw new Error('CLI 未确认删除了一条会话');
  }

  private fetchConversationSizesRaw(): Promise<string> {
    return this.execAgy(['conversations', 'list', '--limit', '0'], {
      timeout: 8_000,
      maxBuffer: 2 * 1024 * 1024,
    }).then(({ stdout }) => stdout);
  }

  private startConversationSizesRefresh(): Promise<Map<string, string>> {
    if (this.inFlightConversationSizes) return this.inFlightConversationSizes;

    const task = this.fetchConversationSizesRaw()
      .then((stdout) => {
        const parsed = parseConversationsListSizes(stdout);
        this.cachedConversationSizes = { value: parsed, expiresAt: Date.now() + 60_000 };
        return parsed;
      })
      .catch(() => {
        // Negative-cache failures for 60s (preserving any prior snapshot) to avoid repeated 8s stalls
        const fallback = this.cachedConversationSizes?.value ?? new Map<string, string>();
        this.cachedConversationSizes = { value: fallback, expiresAt: Date.now() + 60_000 };
        return fallback;
      })
      .finally(() => {
        if (this.inFlightConversationSizes === task) {
          this.inFlightConversationSizes = null;
        }
      });

    this.inFlightConversationSizes = task;
    return task;
  }

  /**
   * Reads saved conversation disk sizes via official `agy conversations list --limit 0`
   * (pure local scan, cached 60s with single-flight deduplication, stale-while-revalidate,
   * 60s failure backoff, and optional bounded wait budget so `/api/sessions` stays snappy).
   */
  async getConversationSizes(forceRefresh = false, maxWaitMs?: number): Promise<Map<string, string>> {
    const now = Date.now();
    if (!forceRefresh && this.cachedConversationSizes) {
      if (now < this.cachedConversationSizes.expiresAt) {
        return this.cachedConversationSizes.value;
      }
      // Stale-while-revalidate: serve previous snapshot immediately and refresh in background
      void this.startConversationSizesRefresh();
      return this.cachedConversationSizes.value;
    }

    const task = this.startConversationSizesRefresh();
    if (typeof maxWaitMs === 'number' && maxWaitMs >= 0) {
      const fallback = this.cachedConversationSizes?.value ?? new Map<string, string>();
      if (maxWaitMs === 0) {
        return fallback;
      }
      let timer: NodeJS.Timeout | null = null;
      try {
        return await Promise.race([
          task,
          new Promise<Map<string, string>>((resolve) => {
            timer = setTimeout(() => resolve(fallback), maxWaitMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return task;
  }

  getDefaultSessionOptions(): { configOptions: AcpConfigOption[]; modes: AcpModesState } {
    const settings = readAgySettingsFile(this.config.agySettingsPath);
    const models: AcpConfigOptionChoice[] =
      this.cachedModelOptions && this.cachedModelOptions.length > 0
        ? this.cachedModelOptions
        : [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          ];

    const prefs = extractSettingsModelPrefs(settings, models);
    const currentThought = prefs.thoughtLevel || 'high';

    const approval =
      typeof settings.approvalMode === 'string'
        ? settings.approvalMode
        : typeof settings.agentMode === 'string'
          ? settings.agentMode
          : 'default';
    const normApproval = approval.trim().toLowerCase();
    const currentModeId =
      normApproval === 'auto'
        ? 'auto'
        : normApproval === 'auto-edit' || normApproval === 'accept-edits'
          ? 'accept-edits'
          : normApproval === 'plan'
            ? 'plan'
            : 'default';

    const modes: AcpModesState = {
      currentModeId,
      availableModes: [
        { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
        { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
        { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
        { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
      ],
    };

    const configOptions: AcpConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: prefs.model || models[0]?.value || 'gemini-4-neon',
        options: models,
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: ['low', 'medium', 'high', 'xhigh'].includes(currentThought) ? currentThought : 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Xhigh' },
        ],
      },
    ];

    return { configOptions, modes };
  }

  async runInfoCommand(
    rawName: string,
    forceRefresh = false,
    bypassQuotaCooldown = false
  ): Promise<CliCommandResult> {
    const name = rawName.replace(/^\/+/, '').trim().toLowerCase();
    const canonical = name === 'quota' ? 'usage' : name;
    if (!ALLOWED_CLI_INFO_COMMANDS.has(canonical)) {
      throw new Error(`Unsupported CLI command: /${rawName}`);
    }

    // Fast path: read permissions directly from settings.json (<2ms instead of ~5s cold CLI boot)
    if (canonical === 'permissions') {
      return this.readLocalPermissions();
    }

    const ttlMs =
      canonical === 'usage' || canonical === 'credits'
        ? this.config.quotaCacheTtlMs
        : INFO_COMMAND_TTL_MS[canonical] ?? 0;
    const now = Date.now();
    if (ttlMs > 0) {
      const cached = this.infoCache.get(canonical);
      if (cached) {
        if (!forceRefresh && now < cached.expiresAt) {
          return cached.value;
        }
        // Prevent direct `/api/cli/usage` or `/api/cli/credits` calls from bypassing the 60s manual cooldown
        if (
          forceRefresh &&
          !bypassQuotaCooldown &&
          (canonical === 'usage' || canonical === 'credits') &&
          now - cached.fetchedAt >= 0 &&
          now - cached.fetchedAt < QUOTA_MANUAL_COOLDOWN_MS
        ) {
          return cached.value;
        }
      }
    }

    const existing = this.inFlightInfo.get(canonical);
    if (existing) return existing;

    const task = this.executeInfoCommand(canonical)
      .then((res) => {
        if (ttlMs > 0 && res.status === 'SUCCESS') {
          const ts = Date.now();
          this.infoCache.set(canonical, { value: res, fetchedAt: ts, expiresAt: ts + ttlMs });
        }
        return res;
      })
      .finally(() => {
        this.inFlightInfo.delete(canonical);
      });

    this.inFlightInfo.set(canonical, task);
    return task;
  }

  private readLocalPermissions(): CliCommandResult {
    const settings = readAgySettingsFile(this.config.agySettingsPath);
    const perms = (settings.permissions && typeof settings.permissions === 'object'
      ? settings.permissions
      : {}) as { allow?: string[]; deny?: string[]; ask?: string[] };
    const allow = Array.isArray(perms.allow) ? perms.allow : [];
    const deny = Array.isArray(perms.deny) ? perms.deny : [];
    const ask = Array.isArray(perms.ask) ? perms.ask : [];
    const lines = [
      ...allow.map((r) => `global\tallow\t${r}`),
      ...deny.map((r) => `global\tdeny\t${r}`),
      ...ask.map((r) => `global\task\t${r}`),
    ];
    return {
      command: 'permissions',
      status: 'SUCCESS',
      response: lines.join('\n'),
      data: {
        settingsPath: this.config.agySettingsPath,
        approvalMode: settings.approvalMode ?? 'default',
        permissions: [{ scope: 'global', allow, deny, ask }],
      },
    };
  }

  private async runFastSubcommand(command: string, args: string[], maxChars = 80_000): Promise<CliCommandResult> {
    const { stdout } = await this.execAgy(args, {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = stdout.trim();
    const response =
      trimmed.length > maxChars
        ? `${trimmed.slice(0, maxChars)}\n\n... [已截断，完整内容超过 ${maxChars} 字符]`
        : trimmed || `(无内容)`;
    return {
      command,
      status: 'SUCCESS',
      response,
    };
  }

  private async executeInfoCommand(canonical: string): Promise<CliCommandResult> {
    // Direct non-print subcommands skip full language server & cloud bootstrap (3x-20x faster)
    if (canonical === 'plugin') {
      return this.runFastSubcommand('plugin', ['plugin', 'list']);
    }
    if (canonical === 'changelog') {
      return this.runFastSubcommand('changelog', ['changelog'], 60_000);
    }
    if (canonical === 'agents') {
      return this.runFastSubcommand('agents', ['agents']);
    }

    let stdout: string;
    let stderr: string;
    try {
      const res = await this.execAgy(['-p', `/${canonical}`, '--output-format', 'json'], {
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      stdout = res.stdout;
      stderr = res.stderr;
    } catch (err) {
      const e = err as { killed?: boolean; signal?: string; stdout?: string; stderr?: string; message?: string };
      const errStdout = typeof e.stdout === 'string' ? e.stdout : '';
      const errStderr = typeof e.stderr === 'string' ? e.stderr : '';
      const parsedErr = parseLastJsonLine(errStdout);
      if (parsedErr) {
        return {
          command: canonical,
          status: String(parsedErr.status || 'ERROR'),
          response: String(parsedErr.response || ''),
          error: typeof parsedErr.error === 'string' ? parsedErr.error : errStderr.trim() || e.message,
        };
      }
      const hint = e.killed
        ? `agy -p /${canonical} 超时（请检查代理配置 AGY_PROXY / HTTP_PROXY，当前代理: ${this.config.proxySummary}）`
        : errStderr.trim() || e.message || `Failed to run /${canonical}`;
      throw new Error(hint, { cause: err });
    }

    const parsed = parseLastJsonLine(stdout);
    if (!parsed) {
      return {
        command: canonical,
        status: 'ERROR',
        response: stdout.trim(),
        error: stderr.trim() || 'Unable to parse CLI JSON response',
      };
    }

    const commandObj = parsed.command as { name?: string; data?: unknown } | undefined;
    return {
      command: commandObj?.name || canonical,
      status: String(parsed.status || 'SUCCESS'),
      response: String(parsed.response || ''),
      data: commandObj?.data,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    };
  }

  /**
   * Passively returns the last fetched usage summary from memory without spawning `agy`.
   */
  getCachedUsage(): UsageSummary | null {
    return this.cachedUsage?.value ?? null;
  }

  /**
   * Passively refreshes `/usage` ONLY when both the cache TTL and the full attempt backoff
   * (`quotaCacheTtlMs`, default 5 min) have elapsed and no fetch is in flight.
   * Skipping `/credits` cuts cold `agy -p` launches in half; enforcing full backoff even after
   * upstream errors prevents 15s retry storms during outages or rate limits.
   */
  async refreshUsageIfStale(): Promise<UsageSummary | null> {
    const now = Date.now();
    if (this.cachedUsage && now < this.cachedUsage.expiresAt) {
      return null;
    }
    const elapsed = now - this.lastUsageAttemptAt;
    if (this.lastUsageAttemptAt > 0 && elapsed >= 0 && elapsed < this.config.quotaCacheTtlMs) {
      return null;
    }
    if (this.inFlightUsage) {
      return null;
    }
    return this.getUsage(false, false);
  }

  private extractCreditsFromResult(
    res: CliCommandResult | null | undefined
  ): { remaining: number; upgradeUri?: string } | undefined {
    if (!res || res.status !== 'SUCCESS') return undefined;
    const cdata = res.data as { remaining_credits?: number; upgrade_uri?: string } | undefined;
    if (cdata && typeof cdata.remaining_credits === 'number') {
      return {
        remaining: cdata.remaining_credits,
        upgradeUri: cdata.upgrade_uri,
      };
    }
    return undefined;
  }

  /**
   * Fetches AI Credits independently of passive `/usage` refreshes using its own TTL and 60s
   * manual cooldown so passive turn-end quota refreshes never short-circuit explicit Credits queries (R01-13).
   * Shared by both cold and warm cache paths so transient `/credits` failures always use 15s backoff
   * instead of being cached for the full normal TTL as an empty balance (R08-10).
   */
  private async ensureCredits(
    forceRefresh: boolean
  ): Promise<{ ok: boolean; value: { remaining: number; upgradeUri?: string } | undefined; error?: string }> {
    const now = Date.now();
    if (this.cachedCredits) {
      if (!forceRefresh && now < this.cachedCredits.expiresAt) {
        return {
          ok: !this.cachedCredits.isError,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
      if (this.cachedCredits.isError && now < this.cachedCredits.expiresAt) {
        return {
          ok: false,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
      const ageMs = now - this.cachedCredits.fetchedAt;
      if (forceRefresh && !this.cachedCredits.isError && ageMs >= 0 && ageMs < QUOTA_MANUAL_COOLDOWN_MS) {
        return {
          ok: true,
          value: this.cachedCredits.value,
          error: this.cachedCredits.error,
        };
      }
    }
    if (this.inFlightCredits) return this.inFlightCredits;

    const task = this.runInfoCommand('credits', true, true)
      .then((res) => {
        const ts = Date.now();
        if (res.status === 'SUCCESS') {
          const parsed = this.extractCreditsFromResult(res);
          // Cache even `undefined` for accounts without Credits so subsequent calls respect TTL & 60s cooldown (R14-04)
          this.cachedCredits = {
            value: parsed,
            error: undefined,
            fetchedAt: ts,
            expiresAt: ts + this.config.quotaCacheTtlMs,
            isError: false,
          };
          return { ok: true, value: parsed };
        }
        const errMsg = res.error || 'Failed to read /credits';
        const preserved = this.cachedCredits?.value;
        this.cachedCredits = {
          value: preserved,
          error: errMsg,
          fetchedAt: ts,
          expiresAt: ts + 15_000,
          isError: true,
        };
        return { ok: false, value: preserved, error: errMsg };
      })
      .catch((err) => {
        const ts = Date.now();
        const errMsg = err instanceof Error ? err.message : String(err);
        const preserved = this.cachedCredits?.value;
        this.cachedCredits = {
          value: preserved,
          error: errMsg,
          fetchedAt: ts,
          expiresAt: ts + 15_000,
          isError: true,
        };
        return { ok: false, value: preserved, error: errMsg };
      })
      .finally(() => {
        if (this.inFlightCredits === task) {
          this.inFlightCredits = null;
        }
      });

    this.inFlightCredits = task;
    return task;
  }

  private mergeCreditsIntoCache(
    summary: UsageSummary,
    creditsResult: { ok: boolean; value: { remaining: number; upgradeUri?: string } | undefined; error?: string }
  ): UsageSummary {
    const merged: UsageSummary = { ...summary };
    if (creditsResult.ok) {
      // Authoritative success: update or explicitly clear old stale balance when account has no remaining_credits (R11-09)
      if (creditsResult.value) {
        merged.credits = creditsResult.value;
      } else {
        delete merged.credits;
      }
      delete merged.creditsError;
    } else {
      const preserved = creditsResult.value ?? summary.credits;
      if (preserved) {
        merged.credits = preserved;
      }
      if (creditsResult.error) {
        merged.creditsError = creditsResult.error;
      }
    }

    if (this.cachedUsage && !this.cachedUsage.value.error) {
      const updatedCached: UsageSummary = { ...this.cachedUsage.value };
      if (creditsResult.ok) {
        if (creditsResult.value) {
          updatedCached.credits = creditsResult.value;
        } else {
          delete updatedCached.credits;
        }
        delete updatedCached.creditsError;
      } else {
        const preserved = creditsResult.value ?? updatedCached.credits;
        if (preserved) {
          updatedCached.credits = preserved;
        }
        if (creditsResult.error) {
          updatedCached.creditsError = creditsResult.error;
        }
      }
      this.cachedUsage = {
        ...this.cachedUsage,
        value: updatedCached,
      };
    }
    return merged;
  }

  async getUsage(forceRefresh = false, includeCredits = true): Promise<UsageSummary> {
    const now = Date.now();
    // Enforce a minimum 60s cooldown on valid cached quota even for manual refreshes
    // to avoid hammering cloud quota endpoints from rapid clicks or multiple tabs.
    if (this.cachedUsage) {
      const isValid = !this.cachedUsage.value.error;
      const ageMs = now - new Date(this.cachedUsage.value.fetchedAt).getTime();
      const canReuseQuota =
        (!forceRefresh && now < this.cachedUsage.expiresAt) ||
        (forceRefresh && isValid && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < QUOTA_MANUAL_COOLDOWN_MS);
      if (canReuseQuota) {
        if (!includeCredits) {
          return this.cachedUsage.value;
        }
        const creditsResult = await this.ensureCredits(forceRefresh);
        return this.mergeCreditsIntoCache(this.cachedUsage.value, creditsResult);
      }
    }

    if (this.inFlightUsage) {
      if (!includeCredits || this.inFlightUsageIncludesCredits) {
        return this.inFlightUsage;
      }
      const [baseSummary, creditsResult] = await Promise.all([
        this.inFlightUsage,
        this.ensureCredits(forceRefresh),
      ]);
      return this.mergeCreditsIntoCache(baseSummary, creditsResult);
    }

    const prevValid = this.cachedUsage && !this.cachedUsage.value.error ? this.cachedUsage.value : null;
    const prevCreditsEntry = this.cachedCredits;
    this.lastUsageAttemptAt = now;
    this.inFlightUsageIncludesCredits = includeCredits;

    const task = this.fetchUsageAndCredits(includeCredits, forceRefresh)
      .then((summary) => {
        if (summary.error) {
          // Preserve last known valid quota buckets when a refresh fails, and use a short 15s negative cache
          const merged: UsageSummary = prevValid
            ? {
                ...prevValid,
                fetchedAt: prevValid.fetchedAt,
                error: summary.error,
              }
            : summary;
          this.cachedUsage = {
            value: merged,
            expiresAt: Date.now() + 15_000,
          };
          return merged;
        }
        // Real executions update `this.cachedCredits` inside `ensureCredits`; this fallback only handles
        // test doubles that override `fetchUsageAndCredits` directly without calling `ensureCredits`.
        if (
          includeCredits &&
          this.cachedCredits === prevCreditsEntry &&
          (!prevCreditsEntry ||
            summary.credits !== prevCreditsEntry.value ||
            summary.creditsError !== prevCreditsEntry.error)
        ) {
          const ts = Date.now();
          const hasCreditsErr = Boolean(summary.creditsError);
          this.cachedCredits = {
            value: summary.credits,
            error: summary.creditsError,
            fetchedAt: ts,
            expiresAt: ts + (hasCreditsErr ? 15_000 : this.config.quotaCacheTtlMs),
            isError: hasCreditsErr,
          };
        }
        const authoritativeNoCredits =
          includeCredits && Boolean(this.cachedCredits && !this.cachedCredits.isError && !summary.credits && !this.cachedCredits.value);
        const attachedCredits = authoritativeNoCredits
          ? undefined
          : summary.credits ?? this.cachedCredits?.value ?? prevValid?.credits;
        const activeCreditsError =
          includeCredits
            ? summary.creditsError ?? (this.cachedCredits?.isError ? this.cachedCredits.error : undefined)
            : this.cachedCredits?.isError && Date.now() < this.cachedCredits.expiresAt
              ? this.cachedCredits.error
              : undefined;
        const mergedSuccess: UsageSummary = { ...summary };
        if (authoritativeNoCredits) {
          delete mergedSuccess.credits;
        } else if (!mergedSuccess.credits && attachedCredits) {
          mergedSuccess.credits = attachedCredits;
        }
        if (activeCreditsError) {
          mergedSuccess.creditsError = activeCreditsError;
        } else {
          delete mergedSuccess.creditsError;
        }
        this.cachedUsage = {
          value: mergedSuccess,
          expiresAt: Date.now() + this.config.quotaCacheTtlMs,
        };
        return mergedSuccess;
      })
      .finally(() => {
        if (this.inFlightUsage === task) {
          this.inFlightUsage = null;
          this.inFlightUsageIncludesCredits = false;
        }
      });

    this.inFlightUsage = task;
    return task;
  }

  private async fetchUsageAndCredits(includeCredits = true, forceRefresh = false): Promise<UsageSummary> {
    const [usageRes, creditsRes] = await Promise.allSettled([
      this.runInfoCommand('usage', true, true),
      includeCredits ? this.ensureCredits(forceRefresh) : Promise.resolve(null),
    ]);

    const fetchedAt = new Date().toISOString();
    const summary: UsageSummary = {
      fetchedAt,
      groups: [],
    };

    if (usageRes.status === 'fulfilled' && usageRes.value.status === 'SUCCESS') {
      const data = usageRes.value.data as
        | {
            description?: string;
            groups?: Array<{
              name?: string;
              description?: string;
              buckets?: Array<{
                id?: string;
                name?: string;
                window?: string;
                remaining_fraction?: number;
                reset_time?: string;
                description?: string;
              }>;
            }>;
          }
        | undefined;

      summary.description = data?.description;
      const groups: QuotaGroup[] = (data?.groups || []).map((g) => ({
        name: g.name || 'Models',
        description: g.description,
        buckets: (g.buckets || []).map((b): QuotaBucket => {
          const frac = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 0;
          return {
            id: b.id || '',
            name: b.name || '',
            window: b.window || '',
            remainingFraction: frac,
            remainingPercent: Math.round(frac * 1000) / 10,
            resetTime: b.reset_time || '',
            description: b.description,
          };
        }),
      }));
      summary.groups = groups;

      const allBuckets = groups.flatMap((g) => g.buckets);
      summary.gemini5h = allBuckets.find((b) => b.id === 'gemini-5h');
      summary.geminiWeekly = allBuckets.find((b) => b.id === 'gemini-weekly');
      summary.thirdParty5h = allBuckets.find((b) => b.id === '3p-5h');
      summary.thirdPartyWeekly = allBuckets.find((b) => b.id === '3p-weekly');
    } else {
      const errMsg =
        usageRes.status === 'rejected'
          ? usageRes.reason instanceof Error
            ? usageRes.reason.message
            : String(usageRes.reason)
          : usageRes.value.error || 'Failed to read /usage';
      summary.error = errMsg;
    }

    if (creditsRes.status === 'fulfilled' && creditsRes.value) {
      if (creditsRes.value.value) {
        summary.credits = creditsRes.value.value;
      }
      if (creditsRes.value.error) {
        summary.creditsError = creditsRes.value.error;
      }
    }

    return summary;
  }
}

function parseLastJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // continue scanning backwards
    }
  }
  return null;
}

export function parseAgyModelsOutput(stdout: string): AcpConfigOptionChoice[] {
  const seen = new Set<string>();
  const out: AcpConfigOptionChoice[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('\t')) continue;
    const [rawSlug, rawLabel] = trimmed.split('\t').map((s) => s.trim());
    if (!rawSlug || !rawLabel) continue;
    // Group effort-suffixed slugs (e.g. gemini-4-neon-high -> gemini-4-neon) matching ACP configOptions
    const effortSuffix = rawSlug.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
    const isFixedEffortModel = /gpt-oss/i.test(rawSlug);
    const baseSlug = effortSuffix && !isFixedEffortModel ? effortSuffix[1] : rawSlug;
    const baseLabel =
      effortSuffix && !isFixedEffortModel
        ? rawLabel.replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '').trim()
        : rawLabel;

    if (seen.has(baseSlug)) continue;
    seen.add(baseSlug);
    out.push({ value: baseSlug, name: baseLabel || baseSlug });
  }
  return out;
}

/**
 * Parses `agy conversations list` tabular stdout into a `sessionId -> size` map (e.g. `"43.1 MB"`).
 */
export function parseConversationsListSizes(stdout: string): Map<string, string> {
  const sizes = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-zA-Z0-9_-]{8,})\s+(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|TB))\s+\d{4}-\d{2}-\d{2}\s+/i
    );
    if (!match) continue;
    const id = match[1];
    const size = match[2].replace(/\s+/, ' ').toUpperCase();
    sizes.set(id, size);
  }
  return sizes;
}

function normalizeThoughtLevelValue(raw: string): string | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === 'extra' || lower === 'max' || lower === 'xhigh') return 'xhigh';
  if (lower === 'low' || lower === 'medium' || lower === 'high') return lower;
  return undefined;
}

/**
 * Extracts preferred base ACP `model` slug and `thoughtLevel` from Antigravity CLI `settings.json`.
 * Handles both display labels (`"Gemini 4 Neon (XHigh)"`), suffixed slugs (`"gemini-4-neon-xhigh"`),
 * fixed-effort slugs (`"gpt-oss-120b-medium"`), and standalone effort keys (`thoughtLevel` / `effort`).
 */
export function extractSettingsModelPrefs(
  settings: Record<string, unknown>,
  availableModels?: AcpConfigOptionChoice[]
): { model?: string; thoughtLevel?: string } {
  const configuredModel = typeof settings.model === 'string' ? settings.model.trim() : '';
  const isFixedEffortModel = /gpt-oss/i.test(configuredModel);

  let thoughtLevel: string | undefined;
  const parenEffort = configuredModel.match(/\((low|medium|high|xhigh|extra|max)\)\s*$/i);
  if (parenEffort && !isFixedEffortModel) {
    thoughtLevel = normalizeThoughtLevelValue(parenEffort[1]);
  } else if (!isFixedEffortModel) {
    const slugEffort = configuredModel.match(/-(low|medium|high|xhigh|max)$/i);
    if (slugEffort) {
      thoughtLevel = normalizeThoughtLevelValue(slugEffort[1]);
    }
  }

  if (!thoughtLevel) {
    for (const key of ['thoughtLevel', 'thinkingLevel', 'reasoningEffort', 'effort']) {
      const val = settings[key];
      if (typeof val === 'string' && val.trim()) {
        const normalized = normalizeThoughtLevelValue(val);
        if (normalized) {
          thoughtLevel = normalized;
          break;
        }
      }
    }
  }

  let model: string | undefined;
  if (configuredModel) {
    const baseModel = isFixedEffortModel
      ? configuredModel
      : configuredModel
          .replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '')
          .replace(/-(low|medium|high|xhigh|max)$/i, '')
          .trim();

    if (availableModels && availableModels.length > 0) {
      const lowerFull = configuredModel.toLowerCase();
      const lowerBase = baseModel.toLowerCase();
      const matched = availableModels.find(
        (m) =>
          m.value.toLowerCase() === lowerFull ||
          m.value.toLowerCase() === lowerBase ||
          m.name.toLowerCase() === lowerFull ||
          m.name.toLowerCase() === lowerBase ||
          lowerFull.startsWith(`${m.name.toLowerCase()} `)
      );
      if (matched) model = matched.value;
    } else if (/^[a-z0-9][a-z0-9._-]+$/i.test(baseModel)) {
      model = baseModel.toLowerCase();
    }
  }

  return { model, thoughtLevel };
}

