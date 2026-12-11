# AGY WebUI — Technical Architecture & ACP Specification (For AI Agents)

> **Audience**: AI coding agents and engineers maintaining, extending, auditing, or reproducing `agy-webui`.
> **Baseline Verified Against**: `Antigravity CLI / Antigravity ACP Server v1.5.18`, Node.js `v24.22.1`, Windows 11 (cross-platform compatible with macOS/Linux).

---

## 1. Design Goal & Compliance Boundaries

`agy-webui` provides a self-hosted, mobile/tablet/desktop responsive web console for controlling a user's **own local** Google Antigravity CLI (`agy`) over a private network (LAN / Tailscale / WireGuard / Cloudflare Tunnel).

### Technical Compliance Boundaries & Residual Risk Disclosure

Per the *Google Antigravity Additional Terms of Service* (`https://antigravity.google/terms`), running the unmodified Antigravity harness via officially supported interfaces — including **wrapping a third-party UI over ACP (Agent Client Protocol)** and invoking the CLI in headless mode — is explicitly permitted, whereas extracting OAuth credentials, modifying/bypassing the official runtime, proxying raw inference for an external custom agent loop, or sharing/pooling/reselling personal subscription quota is prohibited. This project enforces the following technical boundaries:

1. **Official interfaces ONLY**:
   - Interactive agent turns & sessions go strictly through the official **`agy acp`** stdio JSON-RPC 2.0 server (with honest `clientInfo.name = "agy-webui"`).
   - Read-only status/catalog/quota queries go strictly through documented CLI subcommands (`agy --version`, `agy models`, `agy conversations list --limit 0`, `agy agents`, `agy plugin list`, `agy changelog`, and allowlisted `agy -p "/<cmd>" --output-format json`). Quota (`/usage`, `/credits`) is fetched on manual user demand and lazily after a completed conversation turn only when the cache has expired (`>= 300s` default TTL, `60s` manual cooldown) — zero unattended background polling. Official `agy update` is invoked strictly on explicit manual user click in the `/update` modal (pausing/resuming `agy acp` cleanly around binary replacement).
   - Workspace list, permissions, and settings inspection read `~/.gemini/antigravity-cli/settings.json` read-only (with sensitive keys redacted before sending to the browser). Historical uploaded image lazy hydration optionally reads `~/.gemini/antigravity(-cli)/brain/<uuid>/.system_generated/logs/transcript_full.jsonl` (or `transcript.jsonl`) and `.user_uploaded/` strictly read-only (`realpath` containment, zero credentials, silent fallback on format changes or missing files).
2. **Zero credential handling**: Never read, parse, store, proxy, or transmit Google OAuth tokens or Antigravity session cookies/credentials. Authentication to Google stays 100% inside the official `agy` binary.
3. **Never bypass `agy` permissions**: Do NOT pass `--dangerously-skip-permissions` to `agy acp`. All hardcoded `agy` protection boundaries remain enforced by `agy`; for `session/request_permission` requests delegated to the ACP client, `agy-webui` either evaluates the user's own `settings.json` `permissions` (`deny > ask > allow`, strictly fail-closed to manual browser confirmation, replying `allow_once` only when `APPLY_CLI_PERMISSIONS=true`) or forwards every request to the browser (`APPLY_CLI_PERMISSIONS=false`). `ask_question` prompts are bridged interactively via `elicitation/create`.
4. **Personal single-owner scope**: Designed strictly for single-owner private access; never expose publicly or share/pool/resell subscription quota across multiple users. Users needing official hosted remote control or commercial API billing terms should also evaluate `agy remote-control` or `GEMINI_API_KEY` / Vertex AI billing.

---

## 2. System Topology & Data Flow

Production runs as a **single Node.js process** serving REST API, WebSocket, and built React static assets (`dist/client`).

```text
Browser (Phone / Tablet / PC · React + Vite + Tailwind + PWA)
  │
  ├── HTTPS REST (/api/*)     ── Auth, Status, Usage/Credits, CLI Info, Sessions, Git, File Search
  └── WebSocket (/ws)         ── Bi-directional live stream, prompt/steer/cancel, config/mode, permission approval
         │
         ▼
Node.js Server (server/index.ts launcher → server/app.ts · Express + ws)
  ├── AuthService             ── Timing-safe token verify, HMAC-SHA256 HttpOnly cookie, IP rate-limit, WS upgrade guard
  ├── WorkspaceService        ── Live trustedWorkspaces allowlist, Git status/diff (execFile), workspace file walker
  ├── AttachmentStore         ── UID-isolated temp attachment storage, raster inline allowlist, LRU eviction
  ├── CliBridge               ── Cached allowlisted runner for `agy --version` & `agy -p "/<cmd>" --output-format json`
  ├── UpdateService           ── Manual update check, async 202 CLI/WebUI update jobs, maintenance lock, build rollback
  ├── SessionManager          ── In-memory session timeline buffer, reconnect snapshot replay, multi-client fan-out
  └── AcpClient               ── Stdio JSON-RPC 2.0 transport to `agy acp` (auto-restart, maintenance pause/resume)
         │
         │ stdio (NDJSON / JSON-RPC 2.0, shell: false)
         ▼
Official `agy acp` process    ── Local Antigravity runtime, native conversation store, MCP, Skills, Permissions
```

### Session Interoperability With Local CLI / App

Because `agy acp` reads and writes the exact same local Antigravity conversation store as interactive `agy`:
- Historical conversations created on the desktop appear in `session/list` and can be resumed in WebUI via `session/load`.
- Turns sent from WebUI persist natively; returning to the workstation and running `agy -c`, `agy -r <sessionId>`, or `/resume` shows the native conversation and file changes.
- WebUI display names use the session label store. Pin, Done, unread and emoji are browser-local. The export action reads every WebUI message with `limit=0`; it does not copy native storage or attachment files.
- User-confirmed deletion uses official `agy conversations clean` with one full UUID, a matching trusted workspace and an exact dry-run preview. The server rejects deletion while work is active, then briefly stops idle ACP to release Windows file locks, runs `clean --yes` for that UUID, and resumes ACP. The WebUI process, authentication and other native sessions remain intact.
- **Caveat**: An *already-open* local terminal TUI does not live-tail ACP turns; re-open/resume it to view new messages, and avoid sending simultaneous prompts to the same session from both surfaces at the exact same second.

---

## 3. Empirically Verified `agy acp` Wire Protocol

All payloads below were directly observed against `Antigravity ACP Server 1.5.18`.

### 3.1 Client → Server Requests & Notifications

| Method | Kind | Params | Notes |
| --- | --- | --- | --- |
| `initialize` | Request | `{ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } }, clientInfo: { name, version } }` | Returns `agentInfo: { name, version }`, `agentCapabilities`, `authMethods`. Declaring `elicitation: { form: {} }` enables interactive `ask_question` forms. |
| `session/list` | Request | `{}` | Returns `{ sessions: [{ sessionId, cwd, title, updatedAt }] }`. Returns sessions across workspaces; filter client/server-side after path normalization. |
| `session/new` | Request | `{ cwd, mcpServers: [] }` | Returns `{ sessionId, models, modes, configOptions }`. Followed asynchronously by `available_commands_update` and `usage_update`. |
| `session/load` | Request | `{ sessionId, cwd, mcpServers: [] }` | **IMPORTANT**: Replays full history via `session/update` notifications *before* resolving the RPC response. |
| `session/fork` | Request | `{ sessionId, cwd, mcpServers: [] }` | Returns a new session ID with inherited context. WebUI stores `fork: <parent title>` for explicit forks and excludes `/btw` children from the main session list across restarts. |
| `session/prompt` (`/compact`) | Request | `{ sessionId, prompt: [{ type: "text", text: "/compact" }] }` | Runs Antigravity's native compaction in the same session. The runtime writes and applies a `CHECKPOINT`; WebUI verifies the new summary and inserts a display-only timeline card, never a new session or synthetic prompt. |

| `session/close` | Request | `{ sessionId }` | Releases active session handle in ACP memory (does **not** delete saved conversation history). |
| `session/prompt` | Request | `{ sessionId, prompt: [{ type: "text", text }, { type: "image", data, mimeType }] }` | **NO short timeout** (`timeoutMs = 0`): turns can run 30+ minutes. Sending another `session/prompt` while active steers the running turn. |
| `session/cancel` | Notification | `{ sessionId }` | Cancels active turn and abandons open tool calls / pending permissions. |
| `session/set_config_option` | Request | `{ sessionId, configId, value }` | Verified `configId`s: `"model"`, `"thought_level"` (`low`/`medium`/`high`/`xhigh`), `"mode"`. |
| `session/set_mode` | Request | `{ sessionId, modeId }` | Verified `modeId`s: `"default"`, `"accept-edits"`, `"plan"`. |

### 3.2 Server → Client Notifications (`method: "session/update"`)

Envelope: `{ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }`.

Verified `update.sessionUpdate` discriminants:
- `user_message_chunk`: `{ content: { type: "text" | "image", text?, data?, mimeType? } }`
- `agent_thought_chunk`: `{ content: { type: "text", text } }`
- `agent_message_chunk`: `{ content: { type: "text", text } }`
- `tool_call`: `{ toolCallId, name, args, status, kind, title, rawInput, rawOutput?, content?, locations? }`
- `tool_call_update`: partial merge update keyed by `toolCallId` (MUST merge fields, never overwrite omitted keys with `undefined`)
- `plan`: `{ entries: [{ content, status, priority? }] }`
- `usage_update`: `{ used: number, size: number }` — **live context window consumption** (e.g. `428104 / 1048576`)
- `available_commands_update`: `{ availableCommands: [{ name, description }] }` — ACP-native slash commands (`/plan`, `/compact`, `/goal`, `/boost`, `/swarm`, installed skills, etc.)
- `session_info_update`: `{ title }`
- `current_mode_update`: `{ currentModeId }`
- `config_option_update`: `{ configOptions }`

For compaction cards, read `CHECKPOINT` summaries from the current session's full transcript (read-only). Antigravity can truncate even that log when earlier requests are very large. Keep a card for a confirmed, explicitly truncated checkpoint, label its summary unavailable, and continue in the original session. The `usage_update` emitted by `/compact` measures the summarization request; the card instead compares the adjacent ordinary planner inputs, including cached input. The second value remains pending until a planner response supplies it. Historical cards are reconstructed from the same transcript. During ACP replay, standalone `/compact` chunks are ignored so the card replaces the internal command without altering the next user message. WebUI persists only which checkpoint IDs it triggered automatically.

### 3.3 Server → Client Request (`method: "session/request_permission"`)

When a tool triggers an `ask` rule in `settings.json`, `agy acp` sends a JSON-RPC **request** (with `id`):

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "session/request_permission",
  "params": {
    "sessionId": "<uuid>",
    "toolCall": { "toolCallId": "...", "title": "...", "kind": "execute", "rawInput": {} },
    "options": [
      { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
      { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
    ]
  }
}
```

Client MUST reply with the **double-nested `outcome` structure**:

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": {
    "outcome": {
      "outcome": "selected",
      "optionId": "allow_once"
    }
  }
}
```

Or on cancel: `{ "result": { "outcome": { "outcome": "cancelled" } } }`.

### 3.3b Server → Client Request (`method: "elicitation/create"`)

When the agent calls `ask_question` and the client declared `clientCapabilities.elicitation.form = {}`, `agy acp` sends a JSON-RPC request (`method: "elicitation/create"`, note `id` can be a string like `"1"`):
- `params`: `{ sessionId, toolCallId, mode: "form", message, requestedSchema: { type: "object", properties: { q1: { type: "string", title, oneOf: [{ const, title }] }, q1_other: { type: "string", ... }, q2: { type: "array", title, items: { anyOf: [{ const, title }] } }, ... } } }`
- Client replies with `{ "result": { "action": "accept", "content": { "q1": "1", "q2": ["1", "2"] } } }` (or `{ "action": "decline" }` / `{ "action": "cancel" }`).

### 3.4 Critical Protocol Quirks (Do Not Regress)

1. **Windows Leading-Slash `cwd` Quirk**: `agy acp` returns Windows paths in `session/list` as `"/D:/Projects/..."`. Always pass through `normalizeWorkspacePath()` / `toNativePath()` in `server/config.ts` (strip leading `/` before `[A-Za-z]:` on `win32`, canonicalize slashes and lowercase for comparison).
2. **`session/load` Pre-Response Replay & Post-Response Metadata**: `agy acp` replays historical transcript chunks (`user_message_chunk`, `agent_thought_chunk`, `tool_call`, `agent_message_chunk`) *before* resolving `session/load`, while `available_commands_update`, `usage_update`, and `session_info_update` arrive *asynchronously shortly after* `session/new` / `session/load` resolves. `SessionManager` MUST insert `ManagedSessionState` (`isReplaying = true`) before awaiting `session/load`, and briefly settle (up to ~600ms, resolving early once both `acpCommands` and `usage` arrive) before returning the initial snapshot.
3. **Reliable Prompt Submission (`202` ACK), Idempotency & Echo Deduplication**: Prompts are submitted via `POST /api/sessions/:id/prompt` (`SessionManager.acceptAndStartPrompt`), which atomically validates all inputs/attachments (pinning disk-path attachments in `AttachmentStore` for the turn lifecycle with `507` budget protection), shares the cold-load `loadingPromises` barrier, waits for any required in-place compaction, deduplicates retries via `clientMessageId` (protecting active `pending`/`running` turns indefinitely and retaining completed entries for 15 min from `completedAt`), appends `userMsg`, broadcasts `message_append` + versioned `running_state`, and immediately returns HTTP `202` with `{ ok: true, message, reloaded, stateVersion, bootId }` while ACP `session/prompt` runs asynchronously. Draft creation (`POST /api/sessions`) also accepts `clientRequestId` so dropped `201` responses reuse the created session on retry. The frontend clears `Composer` text/attachments **only** after `202` ACK and deduplicates `message_append` by `message.id`; `pendingLocalPromptTexts` suppresses matching immediate ACP `user_message_chunk` echoes.
4. **Reconnect Recovery, `bootId` State Versioning & Auto-Rehydration**: `SessionManager` holds buffered `messages`, `isRunning`, `usage`, `pendingPermissions`, and `pendingElicitations` in memory (evicting idle sessions without subscribers via LRU while calling `session/close` and retaining monotonic `lastSessionStateVersion`). The client tracks per-session `stateVersion` scoped by server `bootId` (`SessionStateVersionTracker` in `shared/protocol.ts`), resetting versions only across actual server restarts so late/retried `reloaded: true` ACKs never regress newer WebSocket states. `ReconnectingWsClient` arms a 10s `pong` timeout on each 25s ping and on tab wake/prompt send (`probeOrReconnect`), detaching dead half-open sockets immediately without stalling in `CLOSING`. Whenever a client reconnects (`ws.onopen`) or returns from background (`visibilitychange`), it re-sends `{ type: "subscribe", sessionId }` and receives a fresh `session_snapshot`. If the underlying `agy acp` process restarts or recycles, `SessionManager.ensureSessionLoadedInAcp()` transparently re-attaches the session (`session/load` with replay suppression) before `sendPrompt` / `setConfigOption` / `setMode`.
5. **Windows System Proxy (WinINET) Inheritance for Go Subprocesses**: `agy.exe` is a Go binary whose `net/http.ProxyFromEnvironment` only inspects `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` environment variables and ignores Windows Registry WinINET System Proxy (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`). When launched from terminals without proxy env vars (e.g., VS Code integrated terminal), `agy acp` and `agy -p /usage` will time out dialing `daily-cloudcode-pa.googleapis.com:443`. `server/config.ts` (`resolveChildProxyEnv`) automatically detects active Windows System Proxy when proxy env vars are absent (and respects explicit `AGY_PROXY` or `AGY_PROXY=direct`) and passes `childEnv` to both `AcpClient` and `CliBridge`.
6. **Cross-Process Trajectory Caching & Manual Sync**: Once a session has been loaded into a long-lived `agy acp` process, its embedded `cascade_manager` keeps the trajectory resident in RAM across `session/close` + `session/load`. Ordinary session clicks do **not** recycle `agy acp`; instead, the user can click **"从本地 CLI 同步最新记录"** (`GET /api/sessions/:id?reload=1`) in the TopBar popover to recycle an idle `agy acp` process on demand and reconcile external CLI turns from disk without losing other idle tabs' WebSocket subscriptions.

---

## 4. Official CLI Bridge (`server/cli-bridge.ts`)

Read-only info commands use fast local/subcommand paths where available and allowlisted `execFile(agyBin, ['-p', '/<cmd>', '--output-format', 'json'])` (`shell: false`) otherwise:

| Command | Execution Path | Purpose & Caching |
| --- | --- | --- |
| `agy --version` | Direct CLI | CLI version badge (also returned by ACP `initialize.agentInfo.version`). |
| `agy models` | Direct CLI (`prewarmModels`) | Populates draft session model selector before first `session/new`. |
| `agy conversations list --limit 0` | Direct CLI (`getConversationSizes`) | Pure local scan of saved conversation disk sizes; prewarmed at boot, cached 60s with stale-while-revalidate, 60s error backoff, and bounded `/api/sessions` wait budget (500ms / 2000ms on `refresh=1`). |
| `/permissions` | Direct read of `settings.json` | Instant (<2ms) local read of `allow` / `deny` / `ask` rules. |
| `/agents`, `/plugin`, `/changelog` | Direct `agy agents` / `agy plugin list` / `agy changelog` | 3x–20x faster than `-p` print mode; cached 5–30 min. |
| `/usage`, `/credits` | `agy -p "/<cmd>" --output-format json` | Manual demand + stale-only refresh on completed turn (zero background polling); cached `QUOTA_CACHE_TTL_SEC` (default 300s) with 60s manual cooldown & 15s error negative cache. |
| `/skills`, `/hooks`, `/help` | `agy -p "/<cmd>" --output-format json` | Cached 5–30 min with single-flight deduplication. |

**Why `/context` is NOT invoked via `agy -p`**: In `v1.5.18`, `agy -p "/context"` returns `ERROR` because `/context` is an interactive TUI panel. Context window usage (`used` / `size` / `%`) is instead obtained directly and live from ACP `session/update` (`usage_update`).

---

## 5. Repository Module Map

| Path | Responsibility | Key Invariants |
| --- | --- | --- |
| `shared/protocol.ts` | Single source of truth for REST, WS, ACP, Quota, Workspace, Chat types, and `SessionStateVersionTracker` | Shared cleanly by both `server/` (`NodeNext`) and `client/` (`Bundler`); defines `bootId`-scoped version comparison and `UsageSummary.creditsError`. |
| `server/config.ts` | Env/CLI parsing, `.agy-webui.token` auto-generation, cross-platform path normalization, live `settings.json` reader, and `projectRoot` vs `runtimeRoot` resolution | Never hardcode OS paths or usernames; always use `os.homedir()` and `path.resolve()`; separates persistent data root (`AGY_WEBUI_DATA_ROOT`) from active isolated release code/assets root (`AGY_WEBUI_RUNTIME_ROOT`). |
| `server/auth.ts` | Timing-safe SHA-256 token verification, per-startup 256-bit random HMAC-SHA256 `HttpOnly` `v3` cookies with per-device `sid` registry, logout revocation epoch (`.agy-webui.epoch`), unified login/`Bearer` rate limiter (IPv4 + IPv6 `/64` + global cap), `TRUST_PROXY`-guarded IP/HTTPS/country resolver | Protects `/api/auth/*`, `/api/*`, and WS HTTP `upgrade`; fresh per-startup random `signingKey` guarantees no session cookie can survive any server restart even if logout disk persistence fails; `POST /api/auth/logout` defaults to `scope: 'current'` (revoking only the caller's `sid` and disconnecting only that `sid`'s WebSockets so other devices stay connected), while `scope: 'all'` rotates global `sessionEpoch`, clears all active `sid`s, disconnects all WS, surfaces HTTP `500` (`persisted: false`) on epoch write failure, and browser `LoginScreen` displays logout errors; explicit logout, TTL expiry, and capacity eviction all unify through `onSessionInvalidated` + `createWsSessionGuard` (`server/ws-guard.ts`) to close matching WS (`4001`) and block inbound commands & outbound `SessionManager` sends for invalidated `sid`s; honors proxy headers **only** from loopback peers according to `TRUST_PROXY=off\|loopback\|cloudflare`. |
| `server/acp-client.ts` | Low-level NDJSON stdio JSON-RPC 2.0 client for `agy acp` | No `shell: true`; auto-restart with exponential backoff; unhandled server requests return JSON-RPC `-32601`; `stopForMaintenance()` awaits Windows `taskkill` + exit verification (`process.kill(pid, 0)`), retains `pendingStopProc` on failure so retries target the original child; `resumeAfterMaintenance()` clears `maintenancePaused` immediately while continuing to block duplicate spawns until the lingering child exits, allowing normal requests to recover cleanly once it exits. |
| `server/attachment-store.ts` | Isolated OS temp-dir attachment storage (POSIX UID-scoped `0o700`, `ENOENT` auto-recovery), MIME/extension raster-image fallback, LRU cap with active-turn reference-counted pinning (`pin`/`unpin`), workspace/session revocation (`revoke`/`revokeBySession`), shutdown cleanup | Never writes into user workspaces; enforces 15 MB per-file / 200 MB store cap and returns `507` before accepting uploads that exceed remaining unpinned budget; only raster images (`png`/`jpeg`/`webp`/`gif`/`avif`) allow `Content-Disposition: inline`, forcing `attachment` + `CSP: sandbox` on SVG/HTML/binary downloads; read-only historical `.user_uploaded/` references carry `workspacePath`/`sessionId`, re-verify live workspace trust on download with `Cache-Control: private, no-store`, and are evicted without unlinking disk files when trust is revoked. |
| `server/session-manager.ts` | High-level session state store, pure `applyAcpSessionUpdate` reducer (deterministic replay IDs), adaptive & cursor-paginated snapshots (`limit=auto\|auto-desktop` + `cursorExpired` recovery + lazy ToolCall detail endpoint), historical `.user_uploaded` image & 3-tier turn/thought/tool timing hydration, per-session config isolation, permission/elicitation callback maps, WS fan-out | Unified `loadingPromises` cold-load barrier across `loadOrGetSession`/`subscribe`/`acceptAndStartPrompt`/`setConfigOption`/`setMode`/`getMessagesBefore`/`getToolCallDetail`; live workspace-trust revocation across cached reads, `handleSessionUpdate`, `broadcastSession`, and ACP `handleServerRequest` (before CLI auto-approval) while preserving `cancelTurn`; active-turn-protected `clientMessageId` & draft `clientRequestId` idempotency; monotonic `lastSessionStateVersion`; live turn, per-thought (post-tool `reasoningStartedAtMs` anchor; fresh block after in-place `plan` updates), and per-tool elapsed timing with permission/elicitation union wait tracking, intermediate text idle auto-finalize (`textIdleFinalizeMs`, default `1500ms`, keyed by `${messageId}:${blockId}:${lastChunkAtMs}` so non-text updates never postpone it and resuming clears interim timing), `TurnMetricsStore` local cache (`cache`), and streaming `transcript.jsonl` fallback (`transcript`, never fabricating timestamps or wait breakdowns); strips inline base64 into `AttachmentStore` and pins disk-path attachments for running turns; auto-rehydrates sessions after ACP restart. |
| `server/turn-metrics-store.ts` | Zero-plaintext local LRU cache (`.agy-webui.turn-metrics.json`) for per-turn, per-thought & per-tool timing metrics | Stores only `(sessionId, userTurnIndex, textHash)` SHA-256 prefix + timestamps/durations/waitMs/`textBlocks`/`thoughtBlocks`/`tools` timings (zero raw prompt text), atomic `0o600` writes, 2000-entry LRU cap, graceful in-memory degradation on corrupt or unwritable files. |
| `server/permission-policy.ts` | ACP client-side evaluator for `settings.json` `permissions` (`allow`/`deny`/`ask`) and `approvalMode` mapping | Strict `deny > ask > allow > ask` precedence (always scans all `deny` rules even if an earlier rule has a parse error); supports Go/RE2 inline regex flags (`(?is)`/`(?s)`), blocks unsupported RE2 constructs (`\A`/`\z`/`\Z`/`\Q`/`\E`/`\p`/`\P`), resolves dangling symlinks & cycles fail-closed, checks `../*` workspace containment & command `workdir`/`Cwd`; auto-approves using `allow_once` only. |
| `server/cli-bridge.ts` | Allowlisted `agy -p "/<cmd>" --output-format json` wrapper, single-flight quota/Credits cache, and CLI maintenance drain gate | Strict `ALLOWED_CLI_INFO_COMMANDS` whitelist; parses last JSON line robustly; passive turn-end refresh fetches `/usage` only with full-TTL backoff on upstream errors; cold & warm Credits queries share `ensureCredits` (independent TTL/60s cooldown, 15s error backoff + visible `creditsError`); `setMaintenanceBlocked` + `waitForIdle(15_000)` drains active read-only child processes before `agy update`. |
| `server/workspace-service.ts` | `trustedWorkspaces` allowlist enforcement, Git status/diff (`execFile`), bounded workspace file search, read-only log preview allowlist | Reloads `settings.json` dynamically on check; rejects path traversal (`..`) and sensitive files/symlinks; `getGitDiff` enumerates repo-wide changes with explicit `-c diff.relative=false -c diff.renames=copies -c diff.renameLimit=5000 --no-ext-diff --no-textconv -M -C` overrides (fail-closed `500` on git error/timeout, surfaced in `GitDrawer`), validates both sides of renames/copies across subdirectories, scopes directory targets via per-file safe lists, and uses `:(literal)` pathspecs; `EXTRA_LOG_DIRS` permits `.log`/`.txt` preview only and is never exposed as a workspace. |
| `server/update-remote.ts` | Remote release fetcher, SemVer comparator, command runner, npm env/path resolution, and log/URL redaction | Strict `https:` + GitHub host (`api.github.com`/`github.com`) + port 443 allowlist, HTTP CONNECT proxy with unified wall-clock deadline (`agent: false`), SemVer prerelease comparison, ANSI stripping, and credential URL redaction. |
| `server/update-fs.ts` | Safe link-free filesystem operations, `node_modules` symlink boundary verifier, and `dist/build-info.json` cryptographic manifest verifier | `classifyNodeModulesSymlinkTarget` & `inspectNodeModulesSymlinkIsolation` reject root/absolute/escaping/dangling symlinks & junctions; `unlinkAllSymlinksInTreeSync`, `verifyNoSymlinksRemainSync`, and `removeDirectoryTreeSafelySync` use `lstatSync` (re-checking before opening directories) without ever traversing symlinks or Windows NTFS junctions; `computeDistArtifactsManifestSync` & `readBaseBuildInfoSync` verify `schemaVersion: 2`, `dirty === false`, exact file set, and per-file + aggregate SHA-256 digests under `dist/client` and `dist/server`. |
| `server/update-release.ts` | Isolated release pointer (`.agy-update-current.json`), exclusive WAL marker (`.agy-update-pending.json`), process artifact identity, post-listen backup cleanup, and detached restart coordinator | `resolveProcessReleaseIdentity` separates booted process identity (`release.json` + `loadedModuleRoot` realpath for isolated releases, SHA-256-verified `dist/build-info.json` for base builds, `mode: 'dev'` + `identityUnknown: true` for `tsx` dev entry, never falling back to live Git `HEAD` or disk pointer); `createPendingUpdateMarkerExclusive` (`O_CREAT \| O_EXCL` with `ownerPid`) prevents concurrent swap corruption; `buildDetachedSelfRestartHelperScript` & `spawnDetachedSelfRestart` verify candidate PID + receipt + TCP (and inline SHA-256 on base rollback/cleanup) and preserve v0/v1 manual confirmation compatibility. |
| `server/update-service.ts` | Manual update checker (`GET /api/updates/check`), async job status (`GET /api/updates/status`), release-gated CLI updater (`POST /api/updates/cli` `202`/`200`), opt-in WebUI self-updater (`POST /api/updates/webui` `202`/`200`), and verified pending-backup confirmation (`POST /api/updates/webui/confirm-pending`) | Orchestrates `UpdateService` (re-exporting public symbols from `update-remote.ts`, `update-fs.ts`, and `update-release.ts` for backwards-compatible imports): zero background polling (`UPDATE_CHECK_CACHE_TTL_SEC`, default 30-min positive cache, 15s error negative cache, response `cacheTtlSec` reports the actual applied TTL and preserves it on cache hits, manual `force=1` bypass); single-flight & maintenance admission lock (`503` on concurrent sessions/prompts/`CliBridge`), releasing `updateInFlight` strictly after staging cleanup and BEFORE publishing retryable terminal job states; verifies `agy acp` exit & drains `CliBridge` before `agy update`; WebUI self-update (`ENABLE_SELF_UPDATE=true`) builds inside an isolated `git worktree` with local Git hooks disabled (`-c core.hooksPath=<emptyDir>`), verifying staging snapshot cleanliness (`HEAD`, `status`, `diff`) before and after build and passing `AGY_BUILD_REQUIRE_CLEAN=1`, prepares an isolated `node_modules` copy BEFORE `npm run build` (verifying symlink boundaries before copy, after copy, after `npm ci`/`npm install` BEFORE build, and after build BEFORE packaging; removing staging strictly via `removeDirectoryTreeSafelySync` + `git worktree prune` without EVER invoking `git worktree remove --force`), verifies candidate `dist/build-info.json` before packaging and before switching `.agy-update-current.json`, packages immutable releases under `.agy-update-releases/rel-<jobId>`, runs shell-free `node --check` + real Node `--self-check`, rejects updates from stale or identity-unknown processes, and never mutates the checkout's Git `HEAD`/refs/index/working tree. |
| `server/routes.ts` | Express router wiring auth, status (`bootId` + frozen `webuiVersion`), usage, config, CLI commands, sessions (incl. `POST /sessions` `clientRequestId`, `POST /sessions/:id/prompt` 202 ACK + `bootId`, `cancel` / `permissions` / `elicitations` HTTP control endpoints), updates (`check` / `status` / `cli` / `webui`), attachments, git, files | Centralized `handleRouteError` maps `WorkspaceError`/`AttachmentError`/`UpdateError`/ACP maintenance/validation errors to 400/403/404/409/502/503/507, plus catch-all JSON 404 for unmatched `/api/*`; all Cookie-authenticated write requests (`POST`/`PUT`/`PATCH`/`DELETE`, incl. `/api/auth/logout` and `/api/updates/*`) enforce trusted `Origin`/`Referer`/`Sec-Fetch-Site` via `validateCookieWriteOrigin` (`server/ws-guard.ts`) while leaving Bearer clients unaffected. |
| `server/index.ts` | Zero-third-party-dependency isolated-release boot launcher (`node:fs`, `node:path`, `node:url`) | In dev (`tsx`) or when `.agy-update-current.json` is absent, directly imports `./app.js`; when `.agy-update-current.json` is present, strictly validates `releaseDirName`, realpath containment inside `.agy-update-releases/`, `release.json` `head === targetHead`, `dist/client/index.html`, and server entry (failing closed with exit code `1` on mismatch/corruption), sets `AGY_WEBUI_DATA_ROOT`/`AGY_WEBUI_RUNTIME_ROOT`/`AGY_WEBUI_RELEASE_*`, and dynamically imports the active release's `app.js` in the exact same PID. |
| `scripts/build.mjs` | Zero-dep atomic snapshot build orchestrator (`npm run build` / `build:client` / `build:server`) | Clean Git checkouts compile both client (Vite) and server (`tsc`) from one detached `git worktree` pinned to `HEAD` with local Git hooks disabled (`-c core.hooksPath=<emptyDir>`), verifying snapshot cleanliness (`HEAD`, `status`, `diff`) both before and after compilation (supporting `AGY_BUILD_REQUIRE_CLEAN=1` fail-closed mode for self-update while keeping local dirty dev builds usable); computes per-file SHA-256 digests (`schemaVersion: 2`, `fileCount`, `artifactsSha256`, `files`) into `dist/build-info.json`, moves any previous `dist/` to an independent `.agy-build-backup-*` sibling outside staging (deleting it ONLY after publish succeeds, reporting restoration ONLY when rollback rename succeeds, and preserving/reporting the backup path whenever rollback fails or another writer occupied `dist/`), deletes staging worktree contents strictly via `lstatSync`-guarded `removeDirectoryTreeSafelySync` without EVER invoking `git worktree remove --force` (calling `git worktree prune` only after removal confirms `ENOENT`), immediately invalidates `dist/build-info.json` on standalone `build:client`/`build:server` or compilation failures, and standalone `scripts/write-build-info.mjs` fails closed to block post-hoc stamping. |
| `server/app.ts` | HTTP + WS server bootstrap, `--self-check` runtime boot probe, security headers (incl. CSP), static `dist/client` SPA hosting from `runtimeRoot` (`/assets` immutable + strict 404, `index.html` `no-cache`), post-listen readiness receipt / `exit` cleanup, graceful shutdown | Defaults to `127.0.0.1:3080`; supports `--self-check` (validates ESM imports, config, Express, and `dist/client/index.html` without binding ports or spawning ACP); generates per-process `bootId` (sent in `/api/status`, session snapshots, `202` ACKs, and initial WS `acp_status`), frozen `webuiVersion`, and frozen booted artifact identity (`resolveProcessReleaseIdentity` with `loadedModuleRoot` and `isDevSource`); blocks WS mutations during updates; server-driven `session_snapshot` rollback on failed `set_config`/`set_mode`; closes WS with `1001` and calls `closeIdleConnections()` on shutdown/self-update. |
| `client/lib/api.ts` | Typed REST client (incl. timeout-guarded `sendPrompt`, `uploadAttachment`, `cancelTurn`, `respondPermission`, `respondElicitation`, `AbortSignal`-aware file/update/status calls) + `ReconnectingWsClient` with exponential backoff, 25s heartbeat & 10s pong-timeout half-open detection | Credentials `same-origin`; automatic reconnect on mobile network switch or dead half-open TCP socket. |
| `client/lib/theme.ts` | Dynamic light/dark theme & `<meta name="theme-color">` / `<meta name="color-scheme">` sync | Runs before first React render (external module, zero inline `<script>`, full CSP compatibility) so HTTPS/PWA browser chrome tracks theme changes. |
| `client/hooks/useAgyWebUI.ts` | Centralized React state & delta patch applier | Intercepts WebUI bridged slash commands; snapshots prompt target context before async upload; validates active workspace/filter scope BEFORE advancing request sequences on `refreshSessions` / `refreshGitStatus` and verifies draft workspace continuity before taking over active view on `createSession`; validates target snapshots via `shouldApplySnapshot` before unsubscribing the currently visible session; per-session `agy_webui_session_config_prefs` in `localStorage`; re-subscribes on WS reconnect, `visibilitychange`, & auto-loaded `202` ACK; refreshes git status on turn completion and receives server `quota_updated` broadcasts when stale cache refreshes. |
| `client/components/*` | Modular responsive UI (`ErrorBoundary`, `LoginScreen`, `TopBar`, `Sidebar`, `ChatArea`, `ImageLightbox`, `PermissionBar`, `ElicitationBar`, `Composer`, `GitDrawer`, `FileViewerDrawer`, `InfoModal`) | Root `ErrorBoundary` prevents blank/black screens on unexpected render failures; mobile-first `100dvh`, `safe-pb`, light/dark source & diff themes with high-contrast `.agy-code-scroll` scrollbars, safe Markdown (no raw HTML injection); `Composer` uses a zero-collapse CSS Grid mirror layout (`grid-cols-1` + `min-w-0`) and `client/lib/composerKeys.ts` (`Ctrl+ArrowLeft` across `\n`); `ChatArea` uses synchronous `useLayoutEffect` + `overflowAnchor: 'none'` + direction-aware stick-to-bottom & live-intent prepend anchoring (`client/lib/chatScroll.ts`) so streaming bursts, newly sent long messages, and delayed history pages never spuriously unpin or jump; `FileViewerDrawer` supports `file://` + relative Markdown file links, in-drawer back/forward history stack (`Alt+←`/`Alt+→`), LRU preview cache, synchronous scroll/view restoration, return-link flash highlight on in-drawer back navigation, and matching `.agy-return-flash` source highlight when closing the drawer opened from chat/composer `onOpenFile` triggers. |
| `tests/*.test.ts` + `tests/helpers.ts` | Modular domain test suites via `npm test` (88 tests across 5 suites) | Split by responsibility for fast targeted & parallel execution: `tests/core.test.ts` (36 tests: config/path normalization, auth/proxy rate-limit, Cookie write-origin CSRF guard & Vite dev proxy `Host` preservation, per-device/global logout & WS session invalidation, `api.logout` timeout/abort, WS guard, permission policy, `WorkspaceService` Git diff / short-read preview & `EXTRA_LOG_DIRS`, gzip, file links, chat stick-to-bottom + delayed prepend scroll & composer `Ctrl+ArrowLeft` helpers, quota expiry display reset, timing formatters & `TurnMetricsStore`), `tests/acp-and-sessions.test.ts` (37 tests: ACP client/reducer/maintenance exit, `SessionManager` pagination/version metadata/idempotency/trust revocation/cold-load barrier/live & cached & transcript turn+thought+tool timing, `AttachmentStore` pinning & historical images, `CliBridge` drain & Credits backoff), `tests/update-service.test.ts` (6 tests: async 202 update jobs, configurable update check cache TTL, maintenance 503 locks, GitHub proxy TLS timeout & allowlist, `--self-check`, lock release), `tests/update-release.test.ts` (5 tests: isolated release multi-hop, WAL/CAS ownership, Git 2.25 concurrent checkout, real `server/index.ts` launcher, detached restart coordinator, process identity vs disk pointer, v0/v1 confirmation), and `tests/update-build-isolation.test.ts` (4 tests: `dist/build-info.json` SHA-256 verification & post-`--self-check` tamper guard, atomic `scripts/build.mjs`, disabled checkout hooks, external backup preservation on double rename / occupied `dist`, `node_modules` symlink/junction isolation, `EACCES` preservation & direct prune cleanup). |

---

## 6. Security Checklist

- **Default bind**: `127.0.0.1` (must explicitly pass `--host 0.0.0.0` or set `HOST` to expose on LAN/Tailscale).
- **Mandatory auth**: Never boots without an auth token; auto-generates 24-byte `base64url` token to `.agy-webui.token` (`0o600`) when `AUTH_TOKEN` is unset.
- **No shell injection**: Every `spawn` / `execFile` call (`agy`, `git`) passes an explicit argument array with default `shell: false`.
- **Workspace sandboxing at API layer**: Every session creation/load, git query, and file search passes through `WorkspaceService.assertTrusted()`. Read-only `EXTRA_LOG_DIRS` is restricted to `.log`/`.txt` file preview only and never enters `trustedWorkspaces`.
- **Proxy header spoofing & auth rate-limit guard**: `getClientIp()` / `formatClientLogMeta()` / `isHttpsRequest()` honor proxy headers only when direct TCP peer is loopback and permitted by `TRUST_PROXY=off|loopback|cloudflare` (default `loopback` uses rightmost `X-Forwarded-For` only and ignores `CF-Connecting-IP`/`CF-IPCountry`; `cloudflare` enables `CF-Connecting-IP`/`CF-IPCountry`). Login and `Authorization: Bearer` authentication share per-IPv4 / IPv6 `/64` rate limits plus a global failure cap and emit `[auth]` / `[ws]` audit logs.
- **Cookie write-origin CSRF guard**: All Cookie-authenticated non-`GET`/`HEAD`/`OPTIONS` HTTP routes (including `/api/auth/logout` and `/api/updates/*`) enforce same-origin / `ALLOWED_ORIGINS` validation via `validateCookieWriteOrigin()` (`server/ws-guard.ts`), blocking same-site cross-origin requests (e.g. different ports or sibling subdomains) while leaving `Authorization: Bearer` clients unaffected.
- **No XSS in Markdown**: `react-markdown` runs without `rehype-raw`.

---

## 7. Verification & Extension Playbook

### Standard Checks After Any Edit

```bash
npm run lint        # Runs ESLint across client, server, shared, and tests
npm run typecheck   # Validates client (tsconfig.json), server (tsconfig.server.json), and tests (tsconfig.test.json)
npm test            # Runs all domain test suites under tests/*.test.ts in parallel
npm run build       # Produces dist/client and dist/server
node dist/server/server/index.js --self-check   # Verifies built ESM boot & dist/client/index.html without binding ports
```

### Live End-to-End Smoke Checklist

When changing ACP, auth, or WS code, start `node dist/server/server/index.js --port 3099` with an ephemeral `AUTH_TOKEN` env var and verify:
1. Unauthenticated `GET /api/status` and `WS /ws` return `401`.
2. `POST /api/auth/login` sets `HttpOnly` cookie and authenticates subsequent REST + WS calls.
3. `GET /api/workspaces/files?cwd=C:\Windows` (or `/etc`) returns `403`.
4. `GET /api/status` reports `acpConnected: true`, non-empty `agyVersion`, and `trustedWorkspaces`.
5. `GET /api/usage` returns numeric `gemini5h` and `geminiWeekly` percentages.
6. `GET /api/sessions` lists sessions and `GET /api/sessions/:id` replays messages + `usage` + `availableCommands`.
7. Authenticated WS `subscribe` immediately returns a matching `session_snapshot`.

### High-Value Future Extensions

- **Multi-root workspaces**: Surface `additionalDirectories` capability in `session/new` so a session can attach multiple `trustedWorkspaces`.
- **Web Push notifications**: Add a minimal Service Worker + VAPID keys if background push is desired when iOS/Android PWA is fully suspended.
- **Structured `InfoModal` renderers**: Upgrade `/permissions`, `/skills`, and `/changelog` tabs from JSON/text view into rich searchable cards.
