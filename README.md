<div align="center">
  <img src="public/icon.svg" alt="AGY WebUI" width="64" height="64" />
  <h1>AGY WebUI</h1>
  <p><strong>Self-hosted, responsive WebUI for Google Antigravity CLI (<code>agy</code>) via the official ACP stdio protocol.</strong></p>
  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.13%2B%20%7C%2024%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20.19+ / 22.13+ / 24+" />
    <img src="https://img.shields.io/badge/Protocol-Official%20ACP-4f46e5?style=flat-square" alt="Official ACP Protocol" />
    <img src="https://img.shields.io/badge/License-MIT-0ea5e9?style=flat-square" alt="MIT License" />
  </p>
</div>

Control your local `agy` coding agent from your phone, tablet, or desktop browser—with full session interoperability, real-time permission approvals, file/diff preview drawers, quota monitoring, and built-in release updates.

> **Compliance & Personal-Use Notice**: Under the *Google Antigravity Additional Terms of Service* (`https://antigravity.google/terms`), running an unmodified Antigravity harness through officially supported interfaces (including third-party UIs built on **ACP / Agent Client Protocol** and headless CLI commands) is permitted. AGY WebUI uses the stock **`agy acp`** stdio interface and official CLI commands (read-only queries plus user-triggered `agy update`) for session operations. For supported CLI versions, it also reads local session checkpoints and transcripts in read-only mode to estimate context usage after compaction and associate reported token counts with individual replies. It **never** reads, parses, or forwards OAuth credentials, never bypasses runtime guardrails, and runs no custom model proxy loop. Restrict deployment strictly to **single-user personal remote access** to your own machine; never pool/share/resell personal quotas or expose an unauthenticated port publicly.

> **UI Language Note**: Front-end UI labels and prompts are currently primarily in Simplified Chinese (contributions for English/i18n localization are welcome).

---

## Screenshots

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.png" />
    <img src="docs/assets/desktop-light.png" alt="AGY WebUI Desktop Interface (adapts to GitHub light/dark theme)" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td align="center" width="28%">
      <img src="docs/assets/mobile-permission.png" alt="Mobile PWA & Real-Time Permission Approval" width="100%" />
      <br />
      <sub><strong>Mobile PWA &amp; Live Approval</strong></sub>
    </td>
    <td align="center" width="36%">
      <img src="docs/assets/file-drawer.png" alt="Slide-Over File Preview Drawer with Line Highlighting" width="100%" />
      <br />
      <sub><strong>File Preview Drawer (<code>file://</code> &amp; Relative Links)</strong></sub>
    </td>
    <td align="center" width="36%">
      <img src="docs/assets/updates-modal.png" alt="Unified Updates Center with GitHub Releases Notes" width="100%" />
      <br />
      <sub><strong>Updates Center &amp; GitHub Release Notes</strong></sub>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
  Client["Browser / Mobile PWA\n(React + Vite + Tailwind)"]
  Server["AGY WebUI Server\n(Express + WebSocket\nAuth / Workspace Guard)"]
  Acp["Official agy acp\n(JSON-RPC over stdio)"]
  Cli["Official agy CLI\n(Read-only queries &\nmanual agy update)"]
  Gh["GitHub Releases\n(Manual check only)"]

  Client <-->|"HTTPS / WSS\n(Cookie or Bearer)"| Server
  Server <-->|"ACP stdio\n(shell: false)"| Acp
  Server -->|"Allowlisted execFile"| Cli
  Server -.->|"Optional manual check\n(HTTPS :443 allowlist)"| Gh
```

---

## Core Features

- **Workspace Sandboxing**: Automatically loads `trustedWorkspaces` from `~/.gemini/antigravity-cli/settings.json` and enforces workspace boundaries across sessions, Git status/diff, and file previews.
- **Local CLI Interoperability**: Create or resume native conversations and continue them in a terminal with `agy -c` / `agy -r <id>` / `/resume`.
- **Session Sidebar Actions**: On desktop, hover for Pin, Done, and More or right-click for the same menu; on mobile, tap More. Pin, Done, unread, and emoji preferences stay in the current browser for the same site. Rename changes the WebUI display name only. Export downloads all WebUI messages as JSON, without original attachment files or lazily loaded tool details. Delete previews one session ID and its size before permanently deleting the native conversation. Close the target in other terminals first.
- **Real-Time Streaming, Timings & Permission Approvals**: Live collapsible thoughts, Markdown/code blocks, tool calls, and diffs with message timestamps, live/frozen elapsed durations (turns, thoughts, tools, and intermediate replies with wait-time breakdown), and real-time **Allow / Reject** cards for `ask` rules with optional chime & browser notifications.
- **Slash Commands, File Drawer & Attachments**:
  - `/` autocomplete for native ACP commands (`/plan`, `/compact`, `/goal`, `/boost`, `/swarm`, Skills) and WebUI bridged commands (`/resume`, `/usage`, `/credits`, `/config`, `/permissions`, `/skills`, `/agents`, `/plugin`, `/hooks`, `/changelog`, `/update`, `/help`);
  - `@` workspace file search, plus slide-over preview drawer for `file://` and relative Markdown links (multi-level back/forward history with `Alt+←`/`Alt+→`, relative path copy, scroll/view restoration, and return-link flash highlight);
  - Image & file uploads (vision images, `embeddedContext` for text files, isolated OS temp storage for PDFs/binaries with zero Git workspace pollution, lazy history loading, and lightbox zoom), live mid-turn steering, and one-click cancellation.
- **Updates Center**: Click the sidebar version badge (or run `/update`) to manually check WebUI Git updates and official `google-antigravity/antigravity-cli` GitHub Releases with collapsible Markdown Release Notes. Updates only run after confirmation (CLI updates verify `agy acp` exit and drain CLI queries before replacing binaries; opt-in `ENABLE_SELF_UPDATE=true` WebUI updates build in an isolated `git worktree` with `--self-check` runtime boot probing, preserve backups until the new server binds its port, and support `bootId` readiness tracking + automatic rollback on failed `spawn` restarts).
- **Large-Session Performance & Quota Visibility**: Adaptive viewport pagination, lazy tool-detail fetching, a context-window meter, **Gemini & 3P 5H / 7D model quotas + reset countdown**, AI Credits balance, and a Git Diff drawer.
- **Compact Mobile Layout**: The session title and connection state share one header row. The top-right session details button opens context usage, quota, files, Git, in-place compaction, and Fork. The composer combines the editor, model controls, and send button in a single card. Open the shield (execution mode) menu to toggle Turbo. It updates the global CLI tool approval setting without switching the conversation's execution mode. The mobile PWA reconnects to the active session after going offline.

---

## Quick Start (Windows / macOS / Linux)

### Prerequisites

1. **Node.js `20.19+` / `22.13+` / `24+`** (`^20.19.0 || ^22.13.0 || >=24.0.0`)
2. Installed and authenticated **Antigravity CLI** (`agy --version` succeeds and `agy` is logged in)
3. At least one trusted directory configured under `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` (falls back to the project root, or add directories via `EXTRA_WORKSPACES`)

### Install & Run

```bash
# 1. Clone the repository
git clone https://github.com/kjqg-cn/agy-webui.git
cd agy-webui

# 2. Install dependencies
npm install

# 3. (Optional) Copy environment template and customize
cp .env.example .env

# 4. Build client & server
npm run build

# 5. Start the server
npm start          # Binds to 127.0.0.1:3080 by default (safest for local or tunnel access)
# Or bind to LAN / Tailscale for phone & tablet access:
npm run start:lan  # Equivalent to: node dist/server/server/index.js --host 0.0.0.0
```

On Windows, `scripts\start-agy-webui.bat` starts the HTTPS proxy and checks for an existing instance. If one is running, choose **R** to restart, **S** to stop, or **Q** to leave it running. The script also accepts `--status`, `--stop`, and `--restart`.

After compaction, AGY 1.5.30 sessions using ACP protocol 1 in shared-process mode can show an estimated context size immediately; the next model request replaces it with the measured value. Unsupported versions or unavailable checkpoint data remain pending rather than displaying a guess. Node 20 uses the optional `better-sqlite3` dependency to read session databases; Node 22.13+ and 24+ use built-in SQLite.

In the same supported AGY mode, local records can provide per-generation statistics such as TTFT, estimated streaming TPS, and cache usage. The estimate divides total output (including thinking tokens) by the recorded streaming duration, excluding TTFT. It does not measure individual token arrivals. When several steps share one generation, the displayed statistics are marked as shared. The cache hit rate is shown only when the required counts are available.

Background Bash lists only commands that AGY assigned a native background task ID. With AGY 1.5.30 and ACP 1 in shared-process mode, WebUI reads the local session database in read-only mode. The counter includes only tasks confirmed running on the current connection. Daemons remain tracked after the parent turn ends. After a disconnect or restart, unconfirmed tasks have unknown status. The exit code comes from the AGY task record and may differ from that of a subprocess. Finished tasks without a recorded exit code show an unknown exit code. `0` means no task is confirmed running; `—` means the mode is unsupported or the task list is unavailable.

For subagent observation, WebUI attaches a dedicated local hooks directory to AGY sessions and stores lifecycle metadata locally. Child conversation contents are loaded through ACP when opened. History from before observation may be incomplete. In supported shared-process mode, you can watch a child live, queue an instruction while it runs, and continue the same child session after it stops normally while the parent request is still running. The child becomes read-only when the parent request ends; process-per-session mode provides a snapshot only. AGY remains responsible for actually dispatching subagents.

When `AUTH_TOKEN` is unset on first start, AGY WebUI generates a high-entropy random token saved to `.agy-webui.token` (`0o600`) and prints it to the terminal.

---

## Recommended Remote Access

**Never** expose this service directly to the public Internet via raw router port forwarding. Use a private channel:

1. **Tailscale / ZeroTier (Recommended)**: Install Tailscale on your workstation and phone/tablet, bind to your Tailscale IP or run `npm run start:lan`, and open `http://<Tailscale-IP>:3080`.
2. **Cloudflare Tunnel**: Keep the default `127.0.0.1:3080` binding, publish via `cloudflared`, set `TRUST_PROXY=cloudflare` in `.env` (enables `CF-Connecting-IP` / `CF-IPCountry` audit logs and IPv4 + IPv6 `/64` rate limiting), and layer Cloudflare Access Email OTP or WAF rules. See [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md) *(Chinese)*.
3. **Trusted Home LAN**: Connect both devices to the same Wi-Fi, run `npm run start:lan`, and visit the LAN IP printed on startup.

**Install as Mobile PWA**:
- **iOS Safari**: Share → **Add to Home Screen**
- **Android Chrome**: Menu → **Add to Home Screen / Install App**

---

## Configuration (`.env`)

Copy [`.env.example`](.env.example) to `.env` and adjust as needed:

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` or Tailscale IP for remote access) |
| `PORT` | `3080` | HTTP/WebSocket listen port |
| `AUTH_TOKEN` | Auto-generated | Login token; auto-generates to `.agy-webui.token` when empty (warns on weak tokens) |
| `ALLOWED_ORIGINS` | Empty | Comma-separated extra `Origin` allowlist for WebSocket upgrades and Cookie-authenticated HTTP write APIs behind a reverse proxy (same-host always allowed) |
| `TRUST_PROXY` | `loopback` | Proxy header policy (`off` / `loopback` / `cloudflare`); `loopback` trusts only rightmost `X-Forwarded-For` from loopback; set `cloudflare` for Cloudflare Tunnel |
| `AUTH_GLOBAL_MAX_FAILURES` | `60` | Global auth failure cap across all IPs (min `15`, protects against distributed brute-force without affecting logged-in cookies) |
| `AUTH_GLOBAL_WINDOW_SEC` | `60` | Global auth rate-limit window in seconds (min `10`) |
| `SESSION_SIZE_WAIT_MS` | `500` | Max wait budget (ms, `0`–`8000`) for conversation disk-size enrichment on `GET /api/sessions` (`0` = non-blocking background refresh) |
| `SESSION_SIZE_REFRESH_WAIT_MS` | `2000` | Max wait budget (ms, `0`–`8000`) when manually refreshing sessions (`refresh=1`) |
| `AGY_BIN` | `agy.exe` / `agy` | Explicit path to `agy` binary if not on `PATH` |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Path to Antigravity CLI `settings.json` |
| `APPLY_CLI_PERMISSIONS` | `true` | Evaluates `settings.json` `permissions` (`deny > ask > allow`, fail-closed to manual popup); set `false` to prompt on every tool |
| `EXTRA_WORKSPACES` | Empty | Comma-separated extra workspace directories appended to `trustedWorkspaces` |
| `EXTRA_LOG_DIRS` | Empty | Comma-separated read-only log directories allowed for `.log`/`.txt` preview only (never exposed as workspaces) |
| `AGY_ACP_PROCESS_PER_SESSION` | `false` | Passes `--process-per-session` to `agy acp` when `true` |
| `QUOTA_CACHE_TTL_SEC` | `300` | 5H/7D quota cache TTL in seconds (min `60`; manual or stale turn-end refresh only, zero background polling) |
| `UPDATE_CHECK_CACHE_TTL_SEC` | `1800` | Update check cache TTL in seconds (default 30 min, min `60`; manual "Re-check" bypasses cache) |
| `AGY_PROXY` | Auto-detect | Proxy URL for `agy` subprocesses & GitHub release checks (e.g. `http://127.0.0.1:7890`); auto-detects Windows WinINET system proxy when unset; set `direct` to bypass |
| `ENABLE_SELF_UPDATE` | `false` | Enables one-click WebUI self-update (`POST /api/updates/webui`); requires clean tracked Git tree, fast-forwardable upstream, and no active sessions |
| `SELF_UPDATE_RESTART_MODE` | `exit` | Post-update restart strategy (`exit` / `spawn`); `exit` exits with code `0` for **unconditional** supervisors (`pm2`, `systemd` `Restart=always`, Docker `--restart=always`, or daemon loop scripts—never `on-failure`); `spawn` launches a detached helper with 15s readiness probing and auto-rollback on boot failure |

---

## Development & Verification

```bash
npm run dev         # Backend dev server with hot reload (:3080)
npm run dev:client  # Frontend Vite dev server (:5173, proxies /api and /ws)
npm run lint        # ESLint across client, server, shared, and tests
npm run typecheck   # Full-stack TypeScript checks (client + server + tests)
npm test            # Run unit & HTTP/WS integration tests (node --test)
npm run build       # Build production bundles (dist/client + dist/server)
```

---

## Documentation & Security

- **Architecture & ACP Wire Reference**: [docs/ARCHITECTURE_FOR_AI.md](docs/ARCHITECTURE_FOR_AI.md)
- **Cloudflare Tunnel Setup *(Chinese)***: [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)
- **Security Policy**: [SECURITY.md](SECURITY.md)
- **License**: [MIT](LICENSE)
