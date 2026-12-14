<div align="center">
  <img src="public/icon.svg" alt="AGY WebUI" width="64" height="64" />
  <h1>AGY WebUI</h1>
  <p><strong>基于官方 ACP 协议的 Google Antigravity CLI (<code>agy</code>) 自托管响应式远程控制台。</strong></p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
  <p>
    <img src="https://img.shields.io/badge/Node.js-20.19%2B%20%7C%2022.13%2B%20%7C%2024%2B-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 20.19+ / 22.13+ / 24+" />
    <img src="https://img.shields.io/badge/Protocol-Official%20ACP-4f46e5?style=flat-square" alt="Official ACP Protocol" />
    <img src="https://img.shields.io/badge/License-MIT-0ea5e9?style=flat-square" alt="MIT License" />
  </p>
</div>

一个可自托管的远程 Web 控制台，基于 Google Antigravity CLI（`agy`）官方公开的 ACP 协议与命令行子命令，让你可以在手机、平板或其他电脑的浏览器中操控本机的 `agy`。

> **合规边界与使用约束**：根据现行 *Google Antigravity Additional Terms of Service*（`https://antigravity.google/terms`），官方已明确允许通过官方支持接口运行未修改的 Antigravity harness（包括通过 **ACP / Agent Client Protocol** 封装第三方 UI 及以 headless 模式调用 CLI）。本项目使用原版 **`agy acp`** 标准 stdio 接口与官方 CLI 命令管理会话（只读查询 `agy --version` / `agy models` / `agy conversations list` / `agy agents` / `agy plugin list` / `agy changelog` / `agy -p "/<cmd>" --output-format json`，以及仅在用户手动点击确认后触发的官方 `agy update`）。对于受支持的 CLI 版本，还会只读本机会话的 checkpoint 和对话记录，估算压缩后的上下文用量，并将可核对的 token 统计对应到各段回复；绝不读取、解析或转发任何 OAuth 凭证，不修改/绕过官方运行时与权限审批，也不存在自定义模型代理循环。请务必将本项目限定为**本人单人私有远程操控本机环境**，严禁多用户共享、汇集（pooling）或转售个人订阅配额，严禁公开暴露未认证端口；如需官方托管方案或企业级 API 计费条款，可同时参考官方 `agy remote-control` 或 `GEMINI_API_KEY` / Vertex AI。

---

## 界面预览

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/desktop-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/desktop-light.png" />
    <img src="docs/assets/desktop-light.png" alt="AGY WebUI 桌面端界面（自动适配 GitHub 深/浅主题）" width="100%" />
  </picture>
</p>

<table>
  <tr>
    <td align="center" width="28%">
      <img src="docs/assets/mobile-permission.png" alt="移动端 PWA 与实时权限审批" width="100%" />
      <br />
      <sub><strong>移动端 PWA 与实时审批</strong></sub>
    </td>
    <td align="center" width="36%">
      <img src="docs/assets/file-drawer.png" alt="侧滑文件预览抽屉与行号高亮" width="100%" />
      <br />
      <sub><strong>文件预览抽屉（<code>file://</code> 与相对链接）</strong></sub>
    </td>
    <td align="center" width="36%">
      <img src="docs/assets/updates-modal.png" alt="统一更新中心与 GitHub Release Note" width="100%" />
      <br />
      <sub><strong>更新中心与 GitHub 更新日志</strong></sub>
    </td>
  </tr>
</table>

---

## 系统拓扑

```mermaid
flowchart LR
  Client["浏览器 / 手机 PWA\n(React + Vite + Tailwind)"]
  Server["AGY WebUI 服务端\n(Express + WebSocket\n鉴权 / 工作区沙箱)"]
  Acp["官方 agy acp\n(stdio JSON-RPC)"]
  Cli["官方 agy CLI\n(只读查询 &\n手动确认 agy update)"]
  Gh["GitHub Releases\n(仅手动检查)"]

  Client <-->|"HTTPS / WSS\n(Cookie 或 Bearer)"| Server
  Server <-->|"ACP stdio\n(shell: false)"| Acp
  Server -->|"白名单 execFile"| Cli
  Server -.->|"可选手动更新检查\n(仅 HTTPS :443 白名单)"| Gh
```

---

## 核心特性

- **工作空间白名单**：自动读取 `~/.gemini/antigravity-cli/settings.json` 中的 `trustedWorkspaces`，支持切换项目并强制阻止越权访问白名单以外的目录。
- **与本机 CLI 会话互通**：可新建或续聊本机历史会话；用 `agy -c` / `agy -r <id>` / `/resume` 可查看原生对话与改动。
- **会话侧栏操作**：桌面悬停有置顶、完成和「⋯」，右键打开同一菜单；手机直接点「⋯」。置顶、完成、未读和 Emoji 只记在当前浏览器的同一站点，完成可恢复。重命名保存为 WebUI 显示名，不覆盖 CLI 原标题；导出下载全部 WebUI 消息的 JSON，不打包附件原件或按需加载的工具详情。删除会先显示会话 ID 和大小，确认后永久删除 CLI 会话；请先关闭本机终端中打开的目标会话。
- **实时流式、耗时统计与权限审批**：流式展示思考过程（可折叠）、Markdown/代码、工具调用与 Diff，支持消息时间与实时/定稿耗时（回合、思考块、工具调用及中间回复，含等待审批耗时明细）；触发 `ask` 规则时网页端实时弹出 **Allow / Reject** 审批卡片并支持提醒音/浏览器通知。
- **完整指令支持**：
  - `/` 自动补全 ACP 原生指令（`/plan`、`/compact`、`/goal`、`/boost`、`/swarm` 及 Skills 等）与 WebUI 桥接指令（`/resume`、`/usage`、`/credits`、`/config`、`/permissions`、`/skills`、`/agents`、`/plugin`、`/hooks`、`/changelog`、`/update`、`/help`）；
  - 点击侧边栏左上角版本号（或 `/update`）即可手动检查 WebUI 远端提交与官方 Antigravity CLI GitHub Releases 新版本及更新说明；仅当检测到新版本且由你确认点击后才执行更新（CLI 更新自动确认 `agy acp` 退出并排空只读 CLI 查询后才替换二进制；WebUI 一键自更新默认关闭，开启 `ENABLE_SELF_UPDATE=true` 后在隔离 `git worktree` 中构建并实机执行 `--self-check` 启动自检，切换后保留旧版备份直至新进程成功监听端口，配合 `bootId` 探活与 `spawn` 模式启动失败自动回滚）；
  - `@` 快速检索当前工作空间文件并插入路径引用；点击会话或文档中的 `file://` 与 Markdown 相对文件链接打开侧滑预览抽屉，支持抽屉内多级返回/前进（`Alt+←`/`Alt+→`）、相对路径复制、滚动与视图模式恢复及返回闪烁定位；
  - 支持图片与文件附件上传（图片直传视觉模型、中小文本通过 ACP `embeddedContext` 注入、PDF/大文件保存至独立临时目录零污染 Git 工作区；历史附件默认懒加载、预选与历史图片均支持点击灯箱查看原图）、运行中插话纠偏（Steering）和一键中断（Cancel）。
- **大会话自适应分页与工具懒加载**：首屏按内容长度加载最近 2–10 条消息；向上滚动加载更早的消息时，阅读位置保持不变。展开工具卡片时才加载工具输入、输出和 Diff。可查看 `agy` 版本、上下文占用、Gemini 和第三方模型的 5H / 7D 额度与刷新倒计时、AI Credits 余额、Git 分支及工作区变更。
- **移动端紧凑布局与断线恢复**：标题和连接状态共用一条顶栏；右上角「会话详情」可查看上下文用量、模型额度，打开文件和 Git，或执行原地压缩和 Fork。编辑器、模型与发送按钮共用一张输入卡。点输入框的盾牌，在「执行模式」菜单内切换 Turbo；它调整全局 CLI 工具审批，不会切换当前会话的执行模式。支持 PWA 添加到手机主屏幕；切后台、锁屏或断网重连后，自动恢复当前会话流与待审批权限卡片。

---

## 快速开始（Windows / macOS / Linux）

### 环境要求

1. **Node.js `20.19+` / `22.13+` / `24+`**（`^20.19.0 || ^22.13.0 || >=24.0.0`）；
2. 已安装并登录 **Antigravity CLI**（终端运行 `agy --version` 正常，且已通过 `agy` 完成账号登录）；
3. 已在 `~/.gemini/antigravity-cli/settings.json` 的 `trustedWorkspaces` 中配置至少一个工作目录（未配置时默认回退到项目根目录，也可通过 `EXTRA_WORKSPACES` 追加）。

### 安装与启动

```bash
# 1. 克隆仓库
git clone https://github.com/kjqg-cn/agy-webui.git
cd agy-webui

# 2. 安装依赖
npm install

# 3. （可选）复制环境变量模板并按需修改
cp .env.example .env

# 4. 构建前后端
npm run build

# 5. 启动服务
npm start          # 默认仅监听 127.0.0.1:3080（最安全，适合本地或隧道转发）
# 或监听局域网 / Tailscale 网卡，供手机/平板访问：
npm run start:lan  # 等价于 node dist/server/server/index.js --host 0.0.0.0
```

Windows 用户也可运行 `scripts\start-agy-webui.bat` 启动 HTTPS 代理。脚本会检测现有实例：运行中可选 **R** 重启、**S** 停止或 **Q** 保持运行并退出菜单；也支持 `--status`、`--stop`、`--restart` 参数。

压缩完成后，使用 ACP 协议 1 和共享进程模式的 AGY 1.5.30 会话可立即显示上下文用量估算值；下一次模型请求后自动换成实测值。不支持的版本或无法读取 checkpoint 时会保持待更新，不会猜测数值。Node 20 使用可选依赖 `better-sqlite3` 只读会话数据库，Node 22.13+ 和 24+ 使用内置 SQLite。

在受支持的 AGY 模式下，WebUI 可根据本地记录显示每次模型生成的首 token 延迟（TTFT）、流式 TPS 估算和缓存用量。流式 TPS 用总输出（含思考）除以首 token 后的流式耗时，不是逐 token 实测。多个步骤共享一次生成时，统计会标注为共享。计算缓存命中率所需的计数缺失时，显示为未知。

「后台 Bash」只显示 AGY 分配了原生任务 ID 的后台命令。WebUI 在 AGY 1.5.30、ACP 1 共享进程模式下只读本机会话数据库，入口数字只统计当前连接能确认仍在运行的任务。父回合结束后仍会跟踪守护进程。断连或重启后，无法确认的任务显示「状态未知」；退出码取自 AGY 的任务记录，可能与命令内部子进程的退出码不同。已结束但缺少退出码的任务显示「退出码未知」。`0` 表示已确认运行中的任务数为零，`—` 表示当前模式不受支持或任务列表暂时无法读取。

为观察子代理，WebUI 会向 AGY 会话附加专用的本地 hooks 目录，并在本机保存生命周期元数据；打开详情时才通过 ACP 加载子会话内容。启用观察之前的历史可能不完整。受支持的共享进程模式可实时查看子会话，在子任务运行中排队追加指令；子任务正常停止且父请求仍在运行时，也可继续原来的子会话。父请求结束后改为只读；单会话独立进程模式仅提供快照。子代理的实际派发仍由 AGY 决定。

首次启动时，若未设置 `AUTH_TOKEN`，程序会自动生成高强度随机口令并保存至项目根目录的 `.agy-webui.token`（同时打印在启动终端中），打开浏览器输入口令即可登录。

---

## 推荐远程访问方式（安全实践）

**强烈不建议**将本服务通过端口映射直接暴露在公网。推荐以下任意一种私有通道：

1. **Tailscale / ZeroTier（最推荐）**：宿主机和手机/平板安装 Tailscale 登录同一账号，启动时指定 Tailscale IP 或 `npm run start:lan`，手机直接访问 `http://<Tailscale-IP>:3080`。
2. **Cloudflare Tunnel**：宿主机保持默认 `127.0.0.1:3080`，通过 `cloudflared` 发布到私有域名（在 `.env` 配置 `TRUST_PROXY=cloudflare` 即可启用 `CF-Connecting-IP` 与 `CF-IPCountry` 日志，按 IPv4 / IPv6 `/64` 独立限流，推荐优先叠加 Cloudflare Access 邮箱 OTP 或免费 WAF + Rate Limiting 规则）。完整配置步骤参见 [docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)。
3. **局域网直连**：手机和电脑连同一 Wi-Fi，运行 `npm run start:lan`，访问启动日志打印的局域网 IP 地址。

**手机端 PWA 安装**：
- iOS Safari：分享按钮 →「添加到主屏幕」
- Android Chrome：菜单 →「添加到主屏幕 / 安装应用」

---

## 配置项（`.env`）

复制 [`.env.example`](.env.example) 为 `.env` 按需修改：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；远程访问设为 `0.0.0.0` 或你的 Tailscale IP |
| `PORT` | `3080` | 监听端口 |
| `AUTH_TOKEN` | 自动生成 | 登录口令；留空自动生成高熵口令并保存到 `.agy-webui.token`（弱口令会打印安全警告） |
| `ALLOWED_ORIGINS` | 空 | 反向代理场景下额外允许的 `Origin` 白名单（逗号分隔，同时作用于 WebSocket 握手与 Cookie 认证的 HTTP 写接口）；同 Host 默认放行 |
| `TRUST_PROXY` | `loopback` | 反代请求头信任模式（`off` / `loopback` / `cloudflare`）；`loopback` 仅认本机回环代理追加的最右端 `X-Forwarded-For`，Cloudflare Tunnel 请显式设为 `cloudflare` 以信任 `CF-Connecting-IP` / `CF-IPCountry` |
| `AUTH_GLOBAL_MAX_FAILURES` | `60` | 全站认证失败全局限流阈值（最小 `15`，防止多 IP 分布式爆破，不影响已登录 Cookie 会话） |
| `AUTH_GLOBAL_WINDOW_SEC` | `60` | 全站认证失败限流时间窗口（秒，最小 `10`） |
| `SESSION_SIZE_WAIT_MS` | `500` | `GET /api/sessions` 冷启动时等待会话磁盘体积查询的最大预算（毫秒，`0`–`8000`；`0` 表示纯非阻塞后台刷新） |
| `SESSION_SIZE_REFRESH_WAIT_MS` | `2000` | 手动刷新历史会话（`refresh=1`）时等待体积查询的最大预算（毫秒，`0`–`8000`） |
| `AGY_BIN` | `agy.exe` / `agy` | 若 `agy` 不在 `PATH` 中，可填绝对路径 |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI 配置文件路径 |
| `APPLY_CLI_PERMISSIONS` | `true` | 是否按 `settings.json` 的 `permissions`（`deny > ask > allow`，异常默认回退人工弹窗）评估 ACP 权限请求；设为 `false` 则全部人工弹窗 |
| `EXTRA_WORKSPACES` | 空 | 额外允许的工作目录（逗号分隔），追加到 `trustedWorkspaces` |
| `EXTRA_LOG_DIRS` | 空 | 额外允许只读预览的日志目录（逗号分隔，仅放行 `.log`/`.txt`，不会作为工作空间加载） |
| `AGY_ACP_PROCESS_PER_SESSION` | `false` | 设为 `true` 时传 `--process-per-session` 给 `agy acp` |
| `QUOTA_CACHE_TTL_SEC` | `300` | 5H/7D 额度缓存 TTL（秒，默认 300s / 最小 60s；支持手动刷新及对话回合结束缓存过期后按需刷新，无后台定时轮询） |
| `UPDATE_CHECK_CACHE_TTL_SEC` | `1800` | 版本更新检查缓存 TTL（秒，默认 1800s 即 30 分钟 / 最小 60s；点击「重新检查」可强制跳过缓存） |
| `AGY_PROXY` | 自动检测 | 为 `agy` 子进程及更新检查指定代理（如 `http://127.0.0.1:7890`）；Windows 未设置 `HTTP_PROXY`/`HTTPS_PROXY` 时会自动读取系统代理，设为 `direct` 可强制直连 |
| `ENABLE_SELF_UPDATE` | `false` | 是否启用网页端一键自更新 WebUI（`POST /api/updates/webui`）；要求项目 Git 已追踪工作区干净、可 `--ff-only` 快进且当前无运行中会话 |
| `SELF_UPDATE_RESTART_MODE` | `exit` | WebUI 自更新完成后的重启策略（`exit` / `spawn`）；`exit` 以退出码 `0` 退出，要求外部守护进程使用**无条件重启**策略（如循环守护脚本 / `pm2` / `systemd` `Restart=always` / Docker `--restart=always`，切勿用 `on-failure`）；`spawn` 由分离辅助进程等待旧进程退出后拉起，并在 15s 未就绪时自动回滚恢复旧版 |

---

## 开发与验证命令

```bash
npm run dev         # 启动后端热重载（:3080）
npm run dev:client  # 另开终端启动前端 Vite 开发服（:5173，自动代理 /api 和 /ws）
npm run lint        # ESLint 静态检查
npm run typecheck   # 全栈 TypeScript 类型检查（含测试）
npm test            # 运行单元测试
npm run build       # 构建生产包（dist/client + dist/server）
```

---

## 架构与安全文档

- **系统架构与 ACP 线协议规范**：[docs/ARCHITECTURE_FOR_AI.md](docs/ARCHITECTURE_FOR_AI.md)
- **Cloudflare Tunnel 部署指南**：[docs/CLOUDFLARE_TUNNEL.md](docs/CLOUDFLARE_TUNNEL.md)
- **安全策略**：[SECURITY.md](SECURITY.md)
- **开源协议**：[MIT](LICENSE)
