# AGY WebUI 接入 Cloudflare Tunnel 配置指南

本文档说明如何通过 **Cloudflare Tunnel** 将本机运行的 `agy-webui` 安全地发布到个人私有域名，实现手机/平板/异地电脑通过 HTTPS 与 WebSocket 远程访问，同时**不在路由器开放任何公网端口**。

> **安全边界提示**：`agy-webui` 仅供个人私有远程操控本机环境。强烈建议保持本机仅监听 `127.0.0.1:3080`，并在 Cloudflare 侧叠加 **Access（邮箱 OTP 等身份认证）**，与项目自带的高熵 `.agy-webui.token` 形成双层防护。

---

## 1. 流量拓扑与原生兼容特性

```text
浏览器 / 手机 PWA (https://agy.example.com · wss://agy.example.com/ws)
  │
  ▼  HTTPS / WSS
Cloudflare Edge (+ 可选 Cloudflare Access 身份鉴权)
  │
  ▼  出站加密隧道（无需公网 IP / 无需端口映射）
本机 cloudflared 守护服务
  │
  ▼  仅本机回环 http://127.0.0.1:3080
本机 AGY WebUI（Node.js 单进程：前端静态资源 + /api/* + /ws）
```

`agy-webui` 已内置以下反代适配，**无需修改源码**即可接入 Cloudflare Tunnel：

- **单端口架构**：生产模式（`npm run build && npm start`）下，页面、REST API（`/api/*`）和 WebSocket（`/ws`）统一由 `127.0.0.1:3080` 提供。
- **HTTPS / WSS 自动适配**：前端根据页面协议自动切 `wss://`，且每 25 秒发送 `ping` 心跳，避免触发 Cloudflare 100 秒空闲断连；后端在回环反代下识别 `X-Forwarded-Proto: https` 自动为 Session Cookie 添加 `Secure` 属性。
- **Origin 校验（WS + Cookie 写接口）**：支持通过 `.env` 中的 `ALLOWED_ORIGINS` 显式放行反代域名，同时覆盖 WebSocket 握手与 Cookie 认证的 HTTP 写请求（同 `Host` 默认放行）。
- **传输压缩**：内置 `/api/*` 大 JSON 响应 `gzip` 压缩（>= 1 KB，零第三方依赖，统一输出 `Vary: Accept-Encoding`）与 WebSocket `perMessageDeflate`（>= 1 KB），大幅减小历史长会话经 Tunnel 上行传输的体积。
- **真实 IP 限流与访问日志**：通过 `.env` 设置 `TRUST_PROXY=cloudflare` 后，仅当 TCP 直连来源为本机回环（本地 `cloudflared`）时识别 `CF-Connecting-IP` 与 `CF-IPCountry`（未显式设置时默认 `TRUST_PROXY=loopback`，仅取 `X-Forwarded-For` 最右端代理追加项，防止非 Cloudflare 反代下伪造 `CF-Connecting-IP`）；登录与 `Authorization: Bearer` 认证共享按 IPv4 / IPv6 `/64` 独立限流 + 全局失败速率上限，并在认证与 WebSocket 建连时输出 `[auth]` / `[ws]` 审计日志。

---

## 2. 前置条件

1. 一个已托管在 **Cloudflare DNS** 下的自有域名（例如 `example.com`）。
2. 本机已满足 `agy-webui` 运行要求（Node.js `20.19+` / `22.13+` / `24+`、已完成 `agy` 账号登录），且已构建生产包：
   ```bash
   npm install
   npm run build
   ```
3. （推荐）确认本机服务可正常响应：
   ```bash
   curl http://127.0.0.1:3080/api/auth/me
   # 预期返回：{"authenticated":false}
   ```

---

## 3. 第一步：在 Cloudflare 控制台创建 Tunnel 与路由

> Cloudflare 新版控制台中，Tunnel 已归入 **`Protect & connect → Networking → Tunnels`**（旧版入口为 `Zero Trust → Networks → Tunnels`）。

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)，在左侧菜单依次进入：
   **`Protect & connect` → `Networking` → `Tunnels`**。
2. 点击右上角 **`+ Create Tunnel`**。
3. 隧道类型选择 **`Cloudflared`**，输入名称（例如 `agy-webui`），点击保存。
4. 在连接器安装页面中，记录官方给出的安装命令里的 **Tunnel Token**（即 `cloudflared service install <TUNNEL_TOKEN>` 后面那串 `eyJ...` 字符串，妥善保管，**切勿提交到 Git**）。
5. 为该隧道添加 **Route / Published application（Public Hostname）**：
   - **Subdomain / Domain**：填你的访问域名，例如 `agy.example.com`；
   - **Service Type**：选 **`HTTP`**（不要选 `HTTPS`）；
   - **URL**：填 **`127.0.0.1:3080`**。
6. 保存后，Cloudflare 会自动在你的域名 DNS 中添加一条指向该 Tunnel 的代理 CNAME 记录。此时在 `Tunnels` 列表中可以看到该隧道状态为 `Inactive`（待本机 `cloudflared` 连上后变为 `Healthy`）。

---

## 4. 第二步：配置 AGY WebUI（`.env`）

在项目根目录复制 `.env.example` 为 `.env`（`.env` 已被 `.gitignore` 忽略），按需修改：

```dotenv
# 仅监听本机回环地址，由本机 cloudflared 转发（最安全）
# 若同时需要局域网 IP 直连，可改为 0.0.0.0
HOST=127.0.0.1
PORT=3080

# 留空即可自动生成或沿用 .agy-webui.token 中的高熵随机口令
AUTH_TOKEN=

# 显式允许 Cloudflare Tunnel 域名的 Origin（同时用于 WebSocket 与 Cookie 写接口，注意不要带末尾斜杠）
ALLOWED_ORIGINS=https://agy.example.com

# 显式启用 Cloudflare 回环反代头信任（读取 CF-Connecting-IP / CF-IPCountry；默认 loopback 仅读 X-Forwarded-For 最右端）
TRUST_PROXY=cloudflare

# 强烈建议填绝对路径，避免开机自启/后台任务环境变量 PATH 缺失找不到 agy
# Windows 示例：C:\Users\<用户名>\AppData\Local\agy\bin\agy.exe
# macOS/Linux 示例：/usr/local/bin/agy
AGY_BIN=

# Antigravity CLI 配置文件路径（后台常驻建议填绝对路径）
AGY_SETTINGS_PATH=

APPLY_CLI_PERMISSIONS=true
EXTRA_WORKSPACES=
# 可选：允许在网页端只读预览外部日志目录中的 .log / .txt（不会作为工作区加载）
EXTRA_LOG_DIRS=
AGY_ACP_PROCESS_PER_SESSION=false
QUOTA_CACHE_TTL_SEC=300
UPDATE_CHECK_CACHE_TTL_SEC=1800

# 留空时在 Windows 下会自动检测系统代理；如需显式指定可填 http://127.0.0.1:7890，直连填 direct
AGY_PROXY=

# 可选：启用网页端 WebUI 一键自更新（默认 false 仅提供检查更新与手动命令复制）
# 注意：SELF_UPDATE_RESTART_MODE=exit 会以退出码 0 优雅退出，要求守护进程使用「无条件重启」策略
# （如死循环守护脚本 / pm2 / Docker --restart=always / systemd Restart=always，切勿用 Restart=on-failure）
ENABLE_SELF_UPDATE=false
SELF_UPDATE_RESTART_MODE=exit
```

> 完整配置说明参见 [.env.example](../.env.example)。修改 `.env` 后需重启 `agy-webui` 生效。

---

## 5. 第三步：安装 `cloudflared` 并配置后台自启

### 5.1 Windows（推荐：Windows 服务 + 睡眠唤醒自恢复）

#### A. 安装 `cloudflared` 并注册开机自启服务

以**管理员身份**打开 PowerShell，执行：

```powershell
# 1. 安装 cloudflared
winget install --id Cloudflare.cloudflared --exact --accept-package-agreements --accept-source-agreements

# 2. 找到已安装的 cloudflared.exe（默认在 Program Files (x86) 或 Program Files）
$cfExe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $cfExe) {
  $cfExe = @('C:\Program Files (x86)\cloudflared\cloudflared.exe', 'C:\Program Files\cloudflared\cloudflared.exe') |
    Where-Object { Test-Path $_ } | Select-Object -First 1
}

# 3. 注册为 Windows 后台服务（建议用交互式隐式输入避免明文写入 PSReadLine 命令历史）
$cfTokenSec = Read-Host -Prompt 'Paste Cloudflare Tunnel Token' -AsSecureString
$cfTokenPlain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($cfTokenSec))
& $cfExe service install $cfTokenPlain
Remove-Variable cfTokenSec, cfTokenPlain -ErrorAction SilentlyContinue
# 如之前曾直接以明文参数执行过 service install，建议清理 (Get-PSReadLineOption).HistorySavePath 中对应记录

# 4. （国内宽带推荐）将隧道协议从默认 QUIC（UDP 7844）切为 HTTP/2（TCP 7844），规避运营商 UDP 限速与丢包
$svcReg = 'HKLM:\SYSTEM\CurrentControlSet\Services\Cloudflared'
$img = (Get-ItemProperty -Path $svcReg -Name ImagePath).ImagePath
if ($img -notmatch '--protocol') {
  Set-ItemProperty -Path $svcReg -Name ImagePath -Value ($img -replace ' tunnel run ', ' tunnel --protocol http2 run ')
}

# 5. 确保开机自启 + 异常崩溃自动重启
Set-Service -Name Cloudflared -StartupType Automatic
sc.exe failure Cloudflared reset= 86400 actions= restart/5000/restart/15000/restart/30000
Restart-Service -Name Cloudflared -Force
Get-Service -Name Cloudflared
```

#### B. 为 `Cloudflared` 增加睡眠/休眠唤醒重连任务（可选但推荐）

电脑从睡眠或休眠恢复后，旧的底层隧道连接偶尔会短暂僵死。可以在**管理员 PowerShell** 中注册一条系统事件计划任务，在唤醒 15 秒后自动刷新服务：

```powershell
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument '-NoProfile -WindowStyle Hidden -Command "Restart-Service -Name Cloudflared -Force -ErrorAction SilentlyContinue; Start-Service -Name Cloudflared -ErrorAction SilentlyContinue"'

$triggerClass = Get-CimClass -ClassName MSFT_TaskEventTrigger -Namespace Root/Microsoft/Windows/TaskScheduler
$trigger = New-CimInstance -CimClass $triggerClass -ClientOnly
$trigger.Enabled = $true
$trigger.Delay = 'PT15S'
$trigger.Subscription = "<QueryList><Query Id='0' Path='System'><Select Path='System'>*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>"

$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName 'Cloudflared-Resume-Ensure' `
  -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force
```

#### C. 配置 `agy-webui` 后台开机/唤醒自启

> **重要提醒**：请**不要**将 `agy-webui` 直接注册为 `LocalSystem`（`SYSTEM`）账户的 Windows 服务。`agy` 需要访问当前登录用户的 `~/.gemini/antigravity-cli/` 配置、用户态登录凭据及 `HKCU` 系统代理，`SYSTEM` 账户无法正确读取它们。

推荐方案：在 `%LOCALAPPDATA%\agy-webui\` 放置一个单实例守护脚本（检查端口 `3080`，空闲时后台拉起 `node dist/server/server/index.js`，退出后 5 秒自恢复，使用命名 Mutex 防止重复启动），配合 3 行隐藏启动 `.vbs` 和当前用户计划任务（**用户登录触发 + 睡眠唤醒事件 `Power-Troubleshooter EventID 1` 触发**，设置 `ExecutionTimeLimit = 0` 永不超时终止）。

---

### 5.2 macOS / Linux

```bash
# macOS (Homebrew)
brew install cloudflared
sudo cloudflared service install <TUNNEL_TOKEN>

# Debian / Ubuntu（可参考 Cloudflare 官方仓库安装 cloudflared 后执行）
sudo cloudflared service install <TUNNEL_TOKEN>
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared
```

`agy-webui` 本身可使用 `launchd`（macOS 用户级 LaunchAgent，若启用 `SELF_UPDATE_RESTART_MODE=exit` 请配置 `<key>KeepAlive</key><true/>`）或 `systemd --user`（Linux 用户级服务，若启用 `SELF_UPDATE_RESTART_MODE=exit` 请务必配置 `Restart=always` 而非 `Restart=on-failure`，避免 `exit(0)` 后服务不再拉起）随当前用户会话后台常驻，确保继承当前用户的 `$HOME` 与 `agy` 凭据。

---

## 6. 第四步（强烈推荐）：公网边缘加固（两种方案任选）

将控制台暴露到公网域名后，建议在 Cloudflare 边缘再加一道防护，拦截外网扫描器。

### 方式 A：Cloudflare Access 邮箱 OTP（防护最完整，需绑卡激活免费 Zero Trust）

> 注：Zero Trust 免费版（50 用户以内）不扣费，但首次开通需要绑定信用卡或 PayPal 验资。

1. 在 Cloudflare Dashboard 左侧依次进入：
   **`Protect & connect` → `Zero Trust` → `Access` → `Applications`**。
2. 点击 **`Add an application`** → 选择 **`Self-hosted`**。
3. **Application domain** 填写与 Tunnel 一致的子域名（例如 `agy.example.com`）。
4. **Session Duration** 建议设为 `7 days` 或 `30 days`（避免手机 PWA 频繁重新验证）。
5. 添加一条 **`Allow`** 策略：
   - **Rule**：`Emails` → 填写你自己的邮箱地址；
   - **Login method**：勾选 `One-time PIN`（免费内置，无需外部 IdP，也可绑定 GitHub/Google 登录）。
6. 保存后，首次访问 `https://agy.example.com` 会先经过 Cloudflare 邮箱一次性验证码认证，通过后再进入 `agy-webui` 的口令登录页。

### 方式 B：Cloudflare 免费版 WAF 自定义规则 + 速率限制（免绑卡，适合个人快速加固）

如果不希望绑卡开通 Zero Trust，可直接使用域名免费套餐自带的 **5 条 WAF Custom Rules** + **1 条 Rate Limiting Rule**：

1. 在 Cloudflare Dashboard 中进入你的域名 → **`SSL/TLS` → `Edge Certificates`**，确认开启 **`Always Use HTTPS`**（避免明文 HTTP 泄露口令或 Cookie）。
2. 进入 **`Security` → `Security rules`**（或 `WAF`）→ 创建自定义规则：
   - **规则 1（地区过滤，推荐）**：
     - 条件：`Hostname equals agy.example.com` 且 `Country is not in {CN, HK, SG, JP, US}`（按你本人及手机代理常用出口地区保留）
     - 动作：**`Block`**
   - **规则 2（未登录首页人机验证，可选）**：
     - 条件：`Hostname equals agy.example.com` 且 `URI Path equals /` 且 `Cookie does not contain agy_webui_session=`
     - 动作：**`Managed Challenge`**
     - **防护边界说明**：该规则仅用于拦截无状态的首页 `/` 扫描器与爬虫（攻击者若自行伪造任意同名 `Cookie: agy_webui_session=1` 头即可绕过，且为避免破坏前端接口与 WebSocket，**切勿**对 `/api/*` 或 `/ws` 启用交互式人机验证）。因此**不要把规则 2 当作身份认证替代品**。
3. **强烈建议叠加免费套餐自带的 1 条 Cloudflare Rate Limiting Rule**（`Security` → `Security rules` → `Rate limiting rules`）：
   - 条件：`Hostname equals agy.example.com` 且 `URI Path starts with /api/auth/`（可按需放宽为 `starts with /api/` 且设置较高阈值避免误伤正常操作）
   - 阈值：例如每 `10 seconds` 超过 `10` 次请求 → 动作 **`Block`**（`10 seconds`）。
4. **必须保持高熵随机口令**：使用 `.agy-webui.token` 自动生成的 24 字节高熵随机口令（**公网暴露下严禁自定义弱口令**），并配合 `.env` 中的 `TRUST_PROXY=cloudflare`，由 `agy-webui` 内置的按 IPv4 / IPv6 `/64` 限流与全局失败速率上限统一保护 `/api/auth/login`、`Authorization: Bearer` 与 `/ws`。

---

## 7. 验证与验收

1. **控制台状态**：回到 **`Protect & connect → Networking → Tunnels`**，确认隧道状态已从 `Inactive` 变为 **`Healthy`**。
2. **接口连通性测试**：
   ```bash
   curl -i https://agy.example.com/api/auth/me
   # 未加 Access 时返回：HTTP/2 200  {"authenticated":false}
   # 已加 Access 时返回：302 跳转至 Cloudflare Access 登录页
   ```
3. **浏览器功能验收**：
   - 打开 `https://agy.example.com`，输入 `.agy-webui.token` 中的口令登录；
   - 确认顶部状态栏 WebSocket 显示已连接（正常建立 `wss://agy.example.com/ws`）；
   - 发送一条测试消息，验证流式输出与刷新页面后会话恢复正常；
   - 手机端可通过浏览器菜单「添加到主屏幕」作为 PWA 使用。
4. **查看访客真实 IP 日志**：
   - 前台运行直接查看终端输出；Windows 后台守护运行则查看 `%LOCALAPPDATA%\agy-webui\server.out.log`（错误/拦截日志在 `server.err.log`）。
   - 登录或打开页面建立 WebSocket 后，可看到类似记录：
     ```text
     [auth] 2026-11-29T01:50:00.000Z login ok ip=203.0.113.10 country=CN
     [ws] 2026-11-29T01:50:01.000Z connected ip=203.0.113.10 country=CN
     ```

---

## 8. 常见排障与运维

| 现象 | 常见原因 | 排查与解决 |
| --- | --- | --- |
| 访问域名报 **`502 Bad Gateway`** | 本机 `agy-webui` 未启动，或 Route 的 Service Type 误选了 `HTTPS` | 检查本机 `http://127.0.0.1:3080/api/auth/me` 是否返回 200；确认 Tunnel 路由指向 `HTTP` + `127.0.0.1:3080` |
| 偶发或持续报 **`HTTP 530`（Cloudflare Error 1033）** | Cloudflare 边缘节点连不上本机 `cloudflared`（隧道进程未运行，或 QUIC/网络波动导致 1~3 秒瞬时重连；不同于 `502`，此时请求尚未到达 `agy-webui`） | 偶发一次直接重发即可（不产生重复消息）；若频繁出现，检查 `Get-Service Cloudflared` 与事件日志，国内宽带建议改用 `--protocol http2` |
| 能打开登录页，但登录后 **WebSocket 一直断开或写接口报 403** | `Origin` 与 `Host` 不匹配或未配置 `ALLOWED_ORIGINS` | 在 `.env` 中设置 `ALLOWED_ORIGINS=https://agy.example.com`（无末尾斜杠）并重启 `agy-webui` |
| Tunnel 一直 **`Inactive`** 或频繁重连 | 所在网络限制了 QUIC（UDP 7844） | 检查本机事件查看器 `Application → Cloudflared` 日志；若提示 QUIC 超时，可改用 `--protocol http2` 启动隧道 |
| 睡眠/休眠唤醒后网页加载卡住 | `Cloudflared` 长连接半开或 `agy-webui` 未在运行 | 手动或通过唤醒计划任务执行 `Restart-Service Cloudflared`，并检查 `agy-webui` 进程是否监听 `3080` |
| 后台自启后提示找不到 `agy` 或模型请求失败 | 后台环境 `PATH` 缺失或未读到代理 | 在 `.env` 中写死 `AGY_BIN` 绝对路径，并确认以当前登录用户身份运行 `agy-webui`（必要时显式配置 `AGY_PROXY`） |
| 仅想临时体验（不想买域名/配服务） | — | 安装 `cloudflared` 后运行 `cloudflared tunnel --url http://127.0.0.1:3080`（Quick Tunnel，每次重启域名会变且**无法挂载 Cloudflare Access 或自定义 WAF**；**仅限短时自测，测完立即 Ctrl+C 停止；严禁使用自定义弱口令，严禁将临时链接分享给他人**） |

### 常用维护命令（Windows 管理员 PowerShell）

```powershell
# 查看 Cloudflared 服务状态
Get-Service Cloudflared

# 重启 Cloudflared 服务
Restart-Service Cloudflared

# 查看最近 20 条 Cloudflared 日志
Get-WinEvent -LogName Application -MaxEvents 20 | Where-Object { $_.ProviderName -like '*Cloudflared*' } | Format-Table TimeCreated,LevelDisplayName,Message -Wrap

# 卸载 Cloudflared Windows 服务
cloudflared.exe service uninstall
```
