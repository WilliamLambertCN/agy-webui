# AGY WebUI

一个可自托管的远程 Web 控制台，基于 Google Antigravity CLI（`agy`）官方公开的 ACP 协议与命令行子命令，让你可以在手机、平板或其他电脑的浏览器中操控本机的 `agy`。

> **合规边界与风险提示**：本项目仅调用官方公开的 **`agy acp`**（Agent Client Protocol 标准 stdio 接口）和官方 CLI 只读查询命令（`agy --version` / `agy models` / `agy agents` / `agy plugin list` / `agy changelog` / `agy -p "/<cmd>" --output-format json`），不读取、不解析、不转发任何 OAuth 凭证，不调用任何未公开内部接口，也不绕过权限审批。本项目仅供**个人私有远程操控本机环境**，请勿对外开放多用户共享、公开暴露端口或用于商业/代调用。对于个人消费级 OAuth 订阅账号，任何通过第三方前端远程驱动本机 CLI 的行为仍可能受厂商政策调整影响；如需官方托管远程控制或完全零政策风险的接口，建议同时关注官方 `agy remote-control` 或改用 `GEMINI_API_KEY` / Vertex AI 计费方案。

---

## 核心特性

- **工作空间白名单**：自动读取 `~/.gemini/antigravity-cli/settings.json` 中的 `trustedWorkspaces`，支持切换项目并强制阻止越权访问白名单以外的目录。
- **与本机 CLI 会话完全互通**：可新建会话或续聊本机的历史会话；回到本机终端后用 `agy -c` / `agy -r <id>` / `/resume` 即可看到在 WebUI 上的完整对话与改动。
- **实时流式与权限审批**：流式展示思考过程（可折叠）、Markdown/代码、工具调用与 Diff；触发 `ask` 规则时网页端实时弹出 **Allow / Reject** 审批卡片并支持提醒音/浏览器通知。
- **完整指令支持**：
  - `/` 自动补全 ACP 原生指令（`/plan`、`/compact`、`/goal`、`/boost`、`/swarm` 及 Skills 等）与 WebUI 桥接指令（`/resume`、`/usage`、`/credits`、`/config`、`/permissions`、`/skills`、`/agents`、`/plugin`、`/hooks`、`/changelog`、`/help`）；
  - `@` 快速检索当前工作空间文件并插入路径引用；
  - 支持图片粘贴/手机相册上传、运行中插话纠偏（Steering）和一键中断（Cancel）。
- **状态监控面板**：展示 `agy` 版本号、当前会话上下文窗口占用（实时 tokens / 1M 进度条）、**Gemini & 3P 模型 5H / 7D 额度与刷新倒计时**、AI Credits 余额、以及当前工作区的 Git 分支与变更 Diff 审查抽屉。
- **移动端优化与断线恢复**：支持 PWA 添加到手机主屏幕；切后台/锁屏/断网重连后自动恢复当前会话流与待审批权限卡片。

---

## 快速开始（Windows / macOS / Linux）

### 环境要求

1. **Node.js >= 20**；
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

首次启动时，若未设置 `AUTH_TOKEN`，程序会自动生成高强度随机口令并保存至项目根目录的 `.agy-webui.token`（同时打印在启动终端中），打开浏览器输入口令即可登录。

---

## 推荐远程访问方式（安全实践）

**强烈不建议**将本服务通过端口映射直接暴露在公网。推荐以下任意一种私有通道：

1. **Tailscale / ZeroTier（最推荐）**：宿主机和手机/平板安装 Tailscale 登录同一账号，启动时指定 Tailscale IP 或 `npm run start:lan`，手机直接访问 `http://<Tailscale-IP>:3080`。
2. **Cloudflare Tunnel + Zero Trust**：宿主机保持默认 `127.0.0.1:3080`，通过 `cloudflared` 映射并叠加邮箱/OTP 认证。
3. **局域网直连**：手机和电脑连同一 Wi-Fi，运行 `npm run start:lan`，访问启动日志打印的局域网 IP 地址。

**手机端 PWA 安装**：
- iOS Safari：分享按钮 →「添加到主屏幕」
- Android Chrome：菜单 →「添加到主屏幕 / 安装应用」

---

## 配置项（`.env`）

复制 `.env.example` 为 `.env` 按需修改：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；远程访问设为 `0.0.0.0` 或你的 Tailscale IP |
| `PORT` | `3080` | 监听端口 |
| `AUTH_TOKEN` | 自动生成 | 登录口令；留空自动生成高熵口令并保存到 `.agy-webui.token`（弱口令会打印安全警告） |
| `ALLOWED_ORIGINS` | 空 | 反向代理场景下额外允许的 WebSocket `Origin` 白名单（逗号分隔）；同 Host 默认放行 |
| `AGY_BIN` | `agy.exe` / `agy` | 若 `agy` 不在 `PATH` 中，可填绝对路径 |
| `AGY_SETTINGS_PATH` | `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI 配置文件路径 |
| `APPLY_CLI_PERMISSIONS` | `true` | 是否按 `settings.json` 的 `permissions`（`deny > ask > allow`，异常默认回退人工弹窗）评估 ACP 权限请求；设为 `false` 则全部人工弹窗 |
| `EXTRA_WORKSPACES` | 空 | 额外允许的工作目录（逗号分隔），追加到 `trustedWorkspaces` |
| `AGY_ACP_PROCESS_PER_SESSION` | `false` | 设为 `true` 时传 `--process-per-session` 给 `agy acp` |
| `QUOTA_CACHE_TTL_SEC` | `300` | 5H/7D 额度缓存 TTL（秒，默认 300s / 最小 60s；支持手动刷新及对话回合结束缓存过期后按需刷新，无后台定时轮询） |
| `AGY_PROXY` | 自动检测 | 为 `agy` 子进程指定代理（如 `http://127.0.0.1:7890`）；Windows 未设置 `HTTP_PROXY`/`HTTPS_PROXY` 时会自动读取系统代理，设为 `direct` 可强制直连 |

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

## 架构与开发文档

关于系统拓扑、实测验证的 `agy acp` 线协议规范、模块职责边界与扩展指南（适合开发者与 AI Coding Agent 快速上手），请参阅：[docs/ARCHITECTURE_FOR_AI.md](docs/ARCHITECTURE_FOR_AI.md)。
