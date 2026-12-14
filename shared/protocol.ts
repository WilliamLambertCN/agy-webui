import type { BackgroundCommandTask } from './background-task.js';
import type { ModelCallStepMetric } from './model-call-history.js';

export interface WorkspaceInfo {
  id: string;
  name: string;
  path: string;
  normalizedPath: string;
  exists: boolean;
  source: 'settings' | 'env' | 'fallback' | 'any';
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
}

export interface WorkspaceBrowseResponse {
  currentPath: string;
  parentPath: string | null;
  entries: WorkspaceBrowseEntry[];
}

export interface WorkspaceTreeEntry {
  name: string;
  relPath: string;
  isDirectory: boolean;
  size?: number;
}

export interface WorkspaceTreeResponse {
  cwd: string;
  relPath: string;
  entries: WorkspaceTreeEntry[];
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string;
  dirty: boolean;
  ahead: number;
  behind: number;
  changedCount: number;
  files: Array<{ status: string; path: string }>;
}

export interface FilePreviewResponse {
  path: string;
  displayPath: string;
  workspaceName: string;
  content: string;
  totalLines: number;
  truncated: boolean;
  isMarkdown: boolean;
}

export interface FilePreviewRequest {
  path: string;
  cwd?: string;
  startLine?: number;
  endLine?: number;
  attachmentId?: string;
  localContent?: {
    content: string;
    truncated?: boolean;
    isMarkdown?: boolean;
  };
}

export interface AttachmentMeta {
  attachmentId: string;
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  size: number;
  isText: boolean;
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: '5h' | 'weekly' | string;
  remainingFraction: number;
  remainingPercent: number;
  resetTime: string;
  description?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface UsageSummary {
  fetchedAt: string;
  description?: string;
  groups: QuotaGroup[];
  gemini5h?: QuotaBucket;
  geminiWeekly?: QuotaBucket;
  thirdParty5h?: QuotaBucket;
  thirdPartyWeekly?: QuotaBucket;
  credits?: {
    remaining: number;
    upgradeUri?: string;
  };
  creditsError?: string;
  error?: string;
}

export interface WebuiContextSettings {
  defaultContextLimit?: number | null;
  modelContextLimits: Record<string, number>;
  autoCompact?: boolean;
}

export type ThinkingLevelOption = 'low' | 'medium' | 'high' | 'xhigh';
export type ApprovalModeOption = 'default' | 'auto-edit' | 'auto' | 'plan';
export type ToolPermissionOption = 'request-review' | 'proceed-in-sandbox' | 'always-proceed' | 'strict';
export type VerbosityOption = 'low' | 'medium' | 'high';

export interface EditableConfigPayload {
  model?: string;
  thoughtLevel?: ThinkingLevelOption;
  approvalMode?: ApprovalModeOption;
  toolPermission?: ToolPermissionOption;
  verbosity?: VerbosityOption;
  allowNonWorkspaceAccess?: boolean;
  useG1Credits?: boolean;
  enableTerminalSandbox?: boolean;
  defaultContextLimit?: number | null;
  modelContextLimits?: Record<string, number | null>;
  autoCompact?: boolean;
}

export interface ConfigResponse {
  settingsPath: string;
  webuiSettingsPath: string;
  settings: Record<string, unknown>;
  availableModels: AcpConfigOptionChoice[];
  availableThoughtLevels: AcpConfigOptionChoice[];
  effective: {
    model: string;
    thoughtLevel: ThinkingLevelOption;
    approvalMode: ApprovalModeOption;
    toolPermission: ToolPermissionOption;
    verbosity: VerbosityOption;
    allowNonWorkspaceAccess: boolean;
    useG1Credits: boolean;
    enableTerminalSandbox: boolean;
    defaultContextLimit: number | null;
    modelContextLimits: Record<string, number>;
    autoCompact: boolean;
  };
}

export interface SystemStatus {
  bootId?: string;
  webuiVersion?: string;
  agyVersion: string;
  acpServerName: string;
  acpConnected: boolean;
  hostname: string;
  platform: string;
  workspaces: WorkspaceInfo[];
  processPerSession: boolean;
  defaultConfigOptions: AcpConfigOption[];
  defaultModes: AcpModesState;
  cachedUsage?: UsageSummary | null;
  toolPermission?: ToolPermissionOption;
  contextLimits?: WebuiContextSettings;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  normalizedCwd: string;
  workspaceName: string;
  title: string;
  updatedAt: string;
  size?: string;
  isTrustedWorkspace: boolean;
  isRunning?: boolean;
  pendingPermissionCount?: number;
  pendingElicitationCount?: number;
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpConfigOptionChoice[];
}

export interface AcpModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AcpModesState {
  currentModeId: string;
  availableModes: AcpModeInfo[];
}

export interface AcpSlashCommand {
  name: string;
  description: string;
  source: 'acp' | 'webui';
  aliases?: string[];
}

export interface ContextUsage {
  estimated?: true;
  used: number;
  size: number;
  percentage: number;
}

export interface ImageAttachment {
  name?: string;
  mimeType: string;
  data: string; // base64 without data: prefix
}

export type TimingSource = 'live' | 'cache' | 'transcript';
export type TurnFinishStatus = 'completed' | 'cancelled' | 'failed';

export interface TurnRequestMetrics {
  firstTextLatencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface AssistantStepUsage {
  outputTokensIncludingThoughts?: number;
  cliReportedCacheReadTokens?: number;
  modelCall?: ModelCallStepMetric;
}

export interface ToolCallItem {
  toolCallId: string;
  name: string;
  title: string;
  kind?: string;
  status: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  modelCall?: ModelCallStepMetric;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<{
    type: string;
    text?: string;
    path?: string;
    oldText?: string;
    newText?: string;
    content?: { type?: string; text?: string };
  }>;
  locations?: Array<{ path: string; line?: number }>;
  detailOmitted?: boolean;
}

export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | string;
  priority?: string;
}

export type ChatBlock =
  | {
      id: string;
      kind: 'text';
      text: string;
      timestamp?: string;
      elapsedMs?: number;
      waitMs?: number;
      isTurnFinal?: boolean;
      timingSource?: TimingSource;
      stepUsage?: AssistantStepUsage;
    }
  | {
      id: string;
      kind: 'thought';
      text: string;
      startedAt?: string;
      completedAt?: string;
      durationMs?: number;
      modelCall?: ModelCallStepMetric;
    }
  | {
      id: string;
      kind: 'image';
      mimeType: string;
      data?: string;
      attachmentId?: string;
      name?: string;
      size?: number;
    }
  | {
      id: string;
      kind: 'file';
      attachmentId?: string;
      name: string;
      mimeType: string;
      size: number;
      isText?: boolean;
    }
  | { id: string; kind: 'tool'; tool: ToolCallItem }
  | { id: string; kind: 'plan'; entries: PlanEntry[] };

export interface ContextCompaction {
  trigger?: 'auto' | 'manual';
  tokensBefore?: number;
  tokensAfter?: number;
  estimated?: true;
  summary?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  timestamp?: string;
  completedAt?: string;
  durationMs?: number;
  waitMs?: number;
  timingSource?: TimingSource;
  turnStatus?: TurnFinishStatus;
  requestMetrics?: TurnRequestMetrics[];
  compaction?: ContextCompaction;
  blocks: ChatBlock[];
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface PendingPermission {
  requestId: string;
  sessionId: string;
  rootSessionId?: string;
  createdAt: string;
  toolCall: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: Array<{ path: string; line?: number }>;
  };
  options: PermissionOption[];
}

export interface ElicitationChoice {
  const: string;
  title?: string;
}

export interface ElicitationPropertySchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: ElicitationChoice[];
  items?: {
    type?: string;
    enum?: string[];
    anyOf?: ElicitationChoice[];
    oneOf?: ElicitationChoice[];
  };
  default?: unknown;
  minimum?: number;
  maximum?: number;
}

export interface PendingElicitation {
  requestId: string;
  sessionId: string;
  toolCallId?: string;
  mode: 'form' | 'url' | string;
  message: string;
  url?: string;
  requestedSchema?: {
    type: 'object';
    properties: Record<string, ElicitationPropertySchema>;
    required?: string[];
  };
  createdAt: string;
}

export interface SubagentObservation {
  conversationId: string;
  rootConversationId: string;
  hookEventName: 'SessionStart' | 'PreInvocation' | 'PostInvocation' | 'Stop';
  status: 'started' | 'active' | 'stopped' | 'unknown';
  terminationReason?: 'NO_TOOL_CALL' | 'MAX_INVOCATIONS' | 'MAX_FORCED_INVOCATIONS' | 'MAX_TOKEN_BUDGET_EXCEEDED'
    | 'ERROR' | 'USER_CANCELED' | 'TERMINAL_STEP_TYPE' | 'TERMINAL_CUSTOM_HOOK' | 'INJECTED_RESPONSE';
  fullyIdle?: boolean;
  startedAt?: number;
  observedAt: number;
}

export type SubagentControl =
  | { mode: 'disabled'; reason: string }
  | { mode: 'queue' | 'continue'; key: string }
  | { mode: 'queued' | 'running' | 'cancelling'; key: string; queuedText?: string };

export interface SessionSnapshot {
  backgroundTasks?: BackgroundCommandTask[] | null;
  subagents?: SubagentObservation[];
  subagentControl?: SubagentControl;
  sessionId: string;
  cwd: string;
  title: string;
  isRunning: boolean;
  isCompacting?: boolean;
  turnStartedAt?: string | null;
  serverNow?: string;
  stateVersion?: number;
  bootId?: string;
  usage: ContextUsage | null;
  configOptions: AcpConfigOption[];
  modes: AcpModesState | null;
  availableCommands: AcpSlashCommand[];
  messages: ChatMessage[];
  totalMessages?: number;
  hasMoreMessages?: boolean;
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
  lastError?: string | null;
}

export interface SessionMessagesPage {
  messages: ChatMessage[];
  totalMessages: number;
  hasMoreMessages: boolean;
  cursorExpired?: boolean;
  stateVersion?: number;
  bootId?: string;
}

export type ClientWsMessage =
  | {
      type: 'subscribe';
      sessionId: string;
      skipSnapshot?: boolean;
      messageLimit?: number | 'auto' | 'auto-desktop';
      preferredConfig?: { model?: string; thoughtLevel?: string };
    }
  | { type: 'unsubscribe'; sessionId: string }
  | {
      type: 'prompt';
      sessionId: string;
      text: string;
      images?: ImageAttachment[];
      attachmentIds?: string[];
      clientMessageId?: string;
    }
  | { type: 'cancel'; sessionId: string }
  | { type: 'set_config'; sessionId: string; configId: string; value: string }
  | { type: 'set_mode'; sessionId: string; modeId: string }
  | {
      type: 'permission_response';
      sessionId: string;
      requestId: string;
      outcome: 'selected' | 'cancelled';
      optionId?: string;
    }
  | {
      type: 'elicitation_response';
      sessionId: string;
      requestId: string;
      action: 'accept' | 'decline' | 'cancel';
      content?: Record<string, unknown>;
    }
  | { type: 'sync_quota' }
  | { type: 'ping' };

export type SubagentFrame =
  | { type: 'subagent_control'; rootId: string; sessionId: string; control: SubagentControl }
  | { type: 'subagent_snapshot'; rootId: string; snapshot: SessionSnapshot; live: boolean }
  | { type: 'subagent_delta'; rootId: string; sessionId: string; patch: SessionDeltaPatch }
  | { type: 'subagent_error'; rootId: string; sessionId: string; message: string };

export type ServerWsMessage =
  | SubagentFrame
  | { type: 'pong' }
  | { type: 'session_snapshot'; snapshot: SessionSnapshot; bootId?: string }
  | { type: 'session_delta'; sessionId: string; patch: SessionDeltaPatch; bootId?: string }
  | { type: 'permission_requested'; permission: PendingPermission; sideChat?: boolean }
  | { type: 'permission_resolved'; sessionId: string; requestId: string }
  | { type: 'elicitation_requested'; elicitation: PendingElicitation; sideChat?: boolean }
  | { type: 'elicitation_resolved'; sessionId: string; requestId: string }
  | { type: 'pending_sync'; permissions: PendingPermission[]; elicitations: PendingElicitation[] }
  | { type: 'quota_updated'; usage: UsageSummary }
  | { type: 'acp_status'; connected: boolean; version: string; error?: string; bootId?: string }
  | { type: 'error'; sessionId?: string; message: string };

export type SessionDeltaPatch =
  | { kind: 'background_tasks_update'; backgroundTasks: BackgroundCommandTask[] | null }
  | { kind: 'subagents_update'; subagents: SubagentObservation[] }
  | { kind: 'message_append'; message: ChatMessage }
  | {
      kind: 'block_text_delta';
      messageId: string;
      blockId: string;
      blockKind: 'text' | 'thought';
      delta: string;
      startedAt?: string;
    }
  | { kind: 'tool_upsert'; messageId: string; tool: ToolCallItem }
  | { kind: 'plan_update'; messageId: string; entries: PlanEntry[] }
  | { kind: 'usage_update'; usage: ContextUsage }
  | { kind: 'compaction_state'; isCompacting: boolean }
  | { kind: 'compaction_usage'; messageId: string; tokensAfter: number }
  | {
      kind: 'running_state';
      isRunning: boolean;
      lastError?: string | null;
      stateVersion?: number;
      turnStartedAt?: string | null;
      serverNow?: string;
    }
  | {
      kind: 'message_meta_update';
      messageId: string;
      messageMeta?: {
        timestamp?: string;
        completedAt?: string;
        durationMs?: number;
        waitMs?: number;
        timingSource?: TimingSource;
        turnStatus?: TurnFinishStatus;
        requestMetrics?: TurnRequestMetrics[];
      };
      blockMeta?: {
        blockId: string;
        timestamp?: string;
        elapsedMs?: number;
        waitMs?: number;
        isTurnFinal?: boolean;
        timingSource?: TimingSource;
        startedAt?: string;
        completedAt?: string;
        durationMs?: number;
        stepUsage?: AssistantStepUsage;
        modelCall?: ModelCallStepMetric | null;
      };
    }
  | { kind: 'metadata_update'; title?: string; configOptions?: AcpConfigOption[]; modes?: AcpModesState; availableCommands?: AcpSlashCommand[] };

export interface CliCommandResult {
  command: string;
  status: string;
  response: string;
  data?: unknown;
  error?: string;
}

export type SelfUpdateRestartMode = 'exit' | 'spawn';

export interface UpdateCommitItem {
  hash: string;
  subject: string;
}

export interface PendingUpdateMarkerInfo {
  valid: boolean;
  protocolVersion: number;
  storageMode?: 'legacy' | 'release';
  phase: 'swapping' | 'restarting' | 'rollback_failed' | 'legacy';
  restartMode: SelfUpdateRestartMode | null;
  jobId: string | null;
  ownerPid?: number | null;
  ownerAlive?: boolean | null;
  backupDirName: string | null;
  releaseDirName?: string | null;
  backupExists: boolean;
  targetHead: string | null;
  prevHead: string | null;
  currentHeadMatchesTarget: boolean;
  canConfirmCleanup: boolean;
}

export interface WebuiUpdateCheckInfo {
  currentVersion: string;
  latestVersion: string | null;
  currentCommit: string | null;
  latestCommit: string | null;
  branch: string | null;
  upstream: string | null;
  isGitRepo: boolean;
  behindCount: number;
  aheadCount: number;
  hasUpdate: boolean;
  workingTreeClean: boolean;
  dirtyFiles: string[];
  dirtyTruncatedCount?: number;
  canFastForward: boolean;
  selfUpdateEnabled: boolean;
  restartMode: SelfUpdateRestartMode;
  commits: UpdateCommitItem[];
  releaseUrl: string;
  releaseVersion?: string | null;
  publishedAt?: string | null;
  releaseNotes?: string | null;
  pendingWarning?: string;
  pendingMarker?: PendingUpdateMarkerInfo | null;
  error?: string;
}

export interface CliUpdateCheckInfo {
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  publishedAt?: string | null;
  releaseNotes?: string | null;
  releaseUrl: string;
  error?: string;
}

export interface UpdateCheckResponse {
  checkedAt: string;
  fromCache?: boolean;
  cacheTtlSec?: number;
  busy: boolean;
  updateInFlight: boolean;
  webui: WebuiUpdateCheckInfo;
  cli: CliUpdateCheckInfo;
}

export type UpdateJobKind = 'cli' | 'webui';
export type UpdateJobState = 'idle' | 'running' | 'restarting' | 'succeeded' | 'failed';

export interface UpdateJobStatus {
  jobId: string | null;
  kind: UpdateJobKind | null;
  state: UpdateJobState;
  phase: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  bootId?: string;
  fromVersion?: string;
  toVersion?: string;
  fromCommit?: string | null;
  toCommit?: string | null;
  updated?: boolean;
  restarting?: boolean;
  restartMode?: SelfUpdateRestartMode;
  output?: string;
  error?: string;
  warning?: string;
  rolledBack?: boolean;
}

export interface UpdateStartResponse {
  ok: true;
  job: UpdateJobStatus;
}

export class SessionStateVersionTracker {
  private bootId: string | null = null;
  private readonly versions = new Map<string, number>();
  private readonly retiredBootIds = new Set<string>();

  /**
   * Advances or initializes the active server generation from an authoritative source
   * (live WebSocket `acp_status` handshake or non-stale `GET /api/status`).
   * Previously retired generations are rejected so delayed responses from an older server
   * can never roll back a newer confirmed generation (R11-05).
   */
  syncBootId(incomingBootId?: string): boolean {
    if (!incomingBootId) return false;
    if (this.retiredBootIds.has(incomingBootId)) return false;
    const changed = Boolean(this.bootId && this.bootId !== incomingBootId);
    if (changed && this.bootId) {
      this.retiredBootIds.add(this.bootId);
      if (this.retiredBootIds.size > 50) {
        const oldest = this.retiredBootIds.values().next().value;
        if (oldest !== undefined) this.retiredBootIds.delete(oldest);
      }
      this.versions.clear();
    }
    this.bootId = incomingBootId;
    return changed;
  }

  getBootId(): string | null {
    return this.bootId;
  }

  getVersion(sessionId: string): number {
    return this.versions.get(sessionId) ?? -1;
  }

  private matchesActiveGeneration(incomingBootId?: string): boolean {
    if (!incomingBootId) return true;
    if (this.retiredBootIds.has(incomingBootId)) return false;
    if (!this.bootId) {
      this.bootId = incomingBootId;
      return true;
    }
    return incomingBootId === this.bootId;
  }

  shouldApplySnapshot(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number') return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion < prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  shouldApplyDelta(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number') return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion < prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  shouldApplyPromptAck(sessionId: string, stateVersion?: number, incomingBootId?: string): boolean {
    if (!this.matchesActiveGeneration(incomingBootId)) return false;
    if (typeof stateVersion !== 'number' || stateVersion < 0) return true;
    const prev = this.versions.get(sessionId) ?? -1;
    if (stateVersion <= prev) return false;
    this.versions.set(sessionId, stateVersion);
    return true;
  }

  reset(): void {
    this.bootId = null;
    this.versions.clear();
    this.retiredBootIds.clear();
  }
}

export const WEBUI_BRIDGED_COMMANDS: AcpSlashCommand[] = [
  { name: 'btw', description: '在右侧侧聊中临时提问（不影响主会话）', source: 'webui' },
  { name: 'compact', description: '原地压缩上下文，保留当前会话与历史', source: 'webui' },
  { name: 'fork', description: '从当前会话创建分支：fork: 原标题', source: 'webui' },
  { name: 'resume', description: '切换或恢复历史会话', source: 'webui' },
  { name: 'usage', description: '查看 5H / 7D 模型额度与 Credits', source: 'webui', aliases: ['quota'] },
  { name: 'credits', description: '查看 AI Credits 余额', source: 'webui' },
  { name: 'config', description: '查看当前 settings.json 配置（已脱敏）', source: 'webui', aliases: ['settings'] },
  { name: 'permissions', description: '查看当前 allow / deny / ask 权限规则', source: 'webui' },
  { name: 'skills', description: '列出所有可用 Skills', source: 'webui' },
  { name: 'agents', description: '列出自定义 Agents', source: 'webui' },
  { name: 'plugin', description: '查看已安装插件', source: 'webui' },
  { name: 'hooks', description: '查看已配置 Hooks', source: 'webui' },
  { name: 'changelog', description: '查看 CLI 更新日志', source: 'webui' },
  { name: 'update', description: '检查并更新 AGY WebUI 与 AGY CLI', source: 'webui', aliases: ['updates'] },
  { name: 'help', description: '查看 CLI 命令帮助', source: 'webui' },
];
