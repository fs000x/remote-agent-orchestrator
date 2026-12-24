# rao 部署手册（v2.1.1）

> **v2.x（自 v2.0.0 起）是硬切换**：没有密码，没有 SSH 传输，没有 `config/devices.json`
> 与 `rda_daemon.mjs`。每台机器装一个 `rao` 包（Node ≥ 20.19.0），用一张
> `rao-join://` bundle 接入独立的 `rao server`。完整设计见
> [DESIGN-V2.md](DESIGN-V2.md)；仓库不变量见 [../AGENTS.md](../AGENTS.md)，
> 测试政策见 [TEST-POLICY.md](TEST-POLICY.md)。

## 0. 拓扑与前提

```
rao server（独立部署，TCP 9700）
   ▲ rao-link/2（Noise_IK v2）        ▲ rao-link/2
rao core A（initiate / admin）     rao core B（execute）
   本地 API 9730 + UI                 本地 API 9730 + UI
   MCP over HTTP 9731                 MCP over HTTP 9731
```

- 每台机器只运行一个 `rao core`；它管理本机身份、本地 API/UI、MCP 与到 server
  的链路。角色位只能由管理员经 bundle 授予：`execute` / `initiate` / `admin`，
  互不隐含。
- `rao server` 只监听 9700（裸 TCP 上的 Noise 链路），不开放 HTTP 管理端口；
  不持有任何节点的私钥，也不保存任何密码。
- 安装 `rao`（三个平台相同）：

```bash
npm install -g rao@2.1.1                 # 发布包
# 或从源码：
npm ci && npm run build && npm install -g .
rao --version                            # 2.1.1
```

> 源码构建需要 Node ≥ 20.19.0（Vite 5 的要求，也是 `engines` 下限）。发布包
> 自带构建好的 `dist/web/`，使用者的 Node 同样要求 ≥ 20.19.0。
> 开发/调试可直接前台运行 `rao core` / `rao server`，无需安装系统服务。

---

## 1. 独立 server

### 1.1 初始化（三平台先做一次）

```bash
# Linux/macOS 系统级路径（Windows 用 C:\ProgramData\rao）
sudo rao server init \
  --data-dir /var/lib/rao \
  --config /etc/rao/server.json \
  --admin-node admin-laptop \
  --public-host rao.example.com:9700
```

- 生成 `server-key.json`（身份根，**必须备份**）、`local-admin.token`、首张
  `roles:["admin"]` bundle（只显示这一次；`--non-interactive` 输出单行 JSON）。
- `--public-host` 写入 `<config>.link.publicAddress`，之后所有本机/远端签发的
  bundle 都用这个地址作为节点拨入的 `srv`；不要填 `127.0.0.1`（除非所有节点
  都在同一台机器）。
- `server.json` 不是机密配置（0644）；同目录下数据文件保持 0600。默认配置：

```json
{
  "link": {
    "bind": "0.0.0.0:9700",
    "maxConnections": 1024,
    "maxConnectionsPerIp": 32,
    "preAuthTimeoutSec": 10,
    "frameMax": 65536,
    "publicAddress": "rao.example.com:9700"
  },
  "status": { "enable": false, "bind": "127.0.0.1:9701" },
  "bundle": { "ttlSec": 86400 }
}
```

### 1.2 Linux（systemd 系统服务）

```bash
sudo rao server init --data-dir /var/lib/rao --config /etc/rao/server.json \
  --admin-node admin-laptop --public-host rao.example.com:9700
sudo rao service install --role server
sudo systemctl status rao-server
sudo journalctl -u rao-server -f
```

`rao service install --role server` 会：

1. 创建系统用户 `rao`（若不存在）与数据目录 `/var/lib/rao`，把此前以 root
   运行的 `init` 写下的数据文件 `chown -R rao` 并确保 `/etc/rao/server.json`
   为 0644；
2. 写入 `/etc/systemd/system/rao-server.service`（`User=rao`、`Restart=on-failure`、
   `NoNewPrivileges=yes`、`ProtectSystem=strict`、`ProtectHome=yes`、
   `PrivateTmp=yes`、`PrivateDevices=yes`、`RestrictAddressFamilies=AF_INET AF_INET6`、
   `ReadWritePaths=/var/lib/rao`），`daemon-reload` 并 `enable --now`。

防火墙/安全组放行 TCP 9700。管理命令以 root 执行时同样读得到
`/var/lib/rao/local-admin.token`：

```bash
sudo rao server status --data-dir /var/lib/rao --config /etc/rao/server.json
sudo rao server nodes  --data-dir /var/lib/rao --config /etc/rao/server.json
sudo rao server bundle --data-dir /var/lib/rao --config /etc/rao/server.json \
  --node exec-box --roles execute
sudo rao server revoke <nodeId> --data-dir /var/lib/rao --config /etc/rao/server.json
```

> 若先 `service install` 后 `init`：服务会先以 `rao` 身份创建数据与密钥，之后
> 再 `systemctl restart rao-server` 让新签发的 admin bundle 进入运行中 server
> 的内存；推荐按上面的顺序先 `init` 后 `service install`。

### 1.3 macOS（LaunchDaemon）

准备专用用户（例如 `rao`），然后：

```bash
sudo rao server init --data-dir /var/lib/rao --config /etc/rao/server.json \
  --admin-node admin-laptop --public-host rao.example.com:9700
sudo rao service install --role server --account rao
```

安装物是 `/Library/LaunchDaemons/com.rao.server.plist`（`UserName=rao`、
`RunAtLoad`、`KeepAlive`，`ProgramArguments` 为 node、`dist/cli.js`、`server`、
`--config /etc/rao/server.json --home /var/lib/rao`）；安装器会 `chown -R` 数据目录、
把 `server.json` 设为 0644 并 `launchctl bootstrap system`。放行入站 TCP 9700
（`pf`/防火墙）。macOS 形态**尚未真机验证**，见 DESIGN-V2 §19.5。

### 1.4 Windows（任务计划，管理员 PowerShell）

```powershell
rao server init --data-dir C:\ProgramData\rao --config C:\ProgramData\rao\server.json `
  --admin-node admin-laptop --public-host rao.example.com:9700
rao service install --role server --at startup --account SYSTEM
```

- 生成 UTF-16LE BOM 的任务计划 XML 到 `C:\ProgramData\rao\service\rao-server.xml`，
  以 `schtasks /Create /TN rao-server /XML … /F` 注册；触发器「启动时」，默认
  `SYSTEM`（或 `--account DOMAIN\user`，启动类触发器用 S4U 登录类型，不保存
  密码）。动作经 `conhost.exe --headless node.exe …` 以免弹出控制台窗口。
- 添加仅限 node.exe、TCP 9700 的入站防火墙规则 `rao server 9700`。
- 用 `icacls` 收紧数据目录 ACL（只留 SYSTEM、Administrators 与任务账户，递归
  现有文件）；需要提升的提示符。可直接用 `rao doctor` 复核。
- 管理命令：`rao server status --data-dir C:\ProgramData\rao` 等。
- 不可用的形态是 Windows 服务：`node.exe` 不是服务程序；本版本用任务计划。

### 1.5 数据目录、备份与升级

数据目录（默认 Linux/macOS `/var/lib/rao`，Windows `C:\ProgramData\rao`，
同机自测 `~/.rao/server/`）：

```
server-key.json       X25519 静态密钥（身份根）        必须备份
nodes.json            nodeId → roles / pub / revoked / lastSeen / remoteVersion  必须备份
bundles.json          bundleId → nodeId / roles / tokenHash(sha256) / exp / usedAt  必须备份
local-admin.token     本机管理 CLI 凭据（仅回环）      可不备份，rao server init 会补
audit.log             JSON Lines，10 MB 轮转 × 5       不含 token/密钥/goal 正文
server.json           配置（可在 /etc/rao 或同一数据目录）
```

- `server-key.json` 丢失 = 所有节点 pin 失效，必须重新签发 bundle 让全部节点
  重新接入。
- 升级：`npm install -g rao@2.x`，然后 `rao restart --role server`（先 drain
  旧进程；任务计划/systemd/launchd 下由管理器重启）或服务管理器重启；节点升级
  `npm install -g rao@2.x && rao restart`。升级后重新执行 `rao setup` 以刷新
  注入宿主配置的 MCP 条目与 `SKILL.md`（内容有差异时才会更新）；旧版写入的
  `_note`/`_raoVersion` 会被 ZCode 严格校验丢弃，升级到本版后必须重跑一次
  `rao setup --agents zcode`。
- 时间：bundle TTL 与审计时间戳依赖系统时钟，服务器启用 NTP。
- 不提供官方 Docker 镜像（DESIGN-V2 D21）。

---

## 2. 节点（每台机器一个 `rao core`）

### 2.1 接入

```bash
rao join 'rao-join://…'          # 交互确认；脚本加 --yes
rao status                       # 查看 nodeId / 角色 / 链路（live|offline|conflict|revoked）
rao start                        # 后台拉起 core；或前台 rao core
```

`rao join` 校验 bundle 格式、指纹与过期时间，写入：

- `~/.rao/core/credentials.json`（0600；Windows 在用户 profile 内）：节点密钥对、
  server pin、`roles`、一次性 `enrollToken`、本地 API 与 MCP token（两个不同值）。
- `~/.rao/core/config.json`：`node.name`/`node.roles`、`server.url` 等。

含 `execute` 角色时，先编辑配置再启动或重启：

```json
{
  "executor": {
    "workspace": { "allow": ["~/work"], "default": "~/work" },
    "initiators": "*",
    "agents": ["builtin"],
    "claudeAutoApprove": false,
    "ensureWorkspace": false,
    "maxConcurrentGoals": 2,
    "env": {}
  }
}
```

**workspace 白名单不是沙箱或隔离**，只是防误派发的守卫；shell 步骤仍以当前
用户执行任意命令。白名单为空时所有 goal 都会被拒（`WORKSPACE_DENIED`）。
初始化成功注册后 core 会丢弃 `enrollToken`（server 只认首次登记用过的 bundle）。

### 2.2 Linux（systemd 用户单元）

```bash
rao join 'rao-join://…'
rao service install                       # 写 ~/.config/systemd/user/rao-core.service
                                          # + PATH/PATHEXT 快照 + managedBy=service
sudo loginctl enable-linger "$USER"       # 未登录也保持运行（doctor 会检查）
systemctl --user status rao-core
journalctl --user -u rao-core -f
```

- 安装器会先 drain 停止正在运行的 core，再由 systemd 启动新实例（不用
  `systemctl --user enable --now` 之外的额外守护）。
- 注销后持续在线依赖 linger；`rao doctor` 在未开启时给 warn 与命令提示。
- 停止/重启走 `rao stop` / `rao restart`（drain 运行中 goal，默认最多等 60 s，
  超时取消并回收进程树）；`rao service uninstall` 停止并移除单元、数据保留、
  `managedBy` 恢复 `none`。

### 2.3 macOS（launchd）

- 以普通用户执行 `rao service install`：安装 **LaunchAgent**
  `~/Library/LaunchAgents/com.rao.core.plist`（`launchctl bootstrap gui/<uid>`）。
  普通用户的 LaunchAgent 受 TN3179 本地网络隐私限制，server 不在同网段时给
  系统放行（见 DESIGN-V2 §13.3）。
- 以 root 执行 `rao service install`：安装 **LaunchDaemon**
  `/Library/LaunchDaemons/com.rao.core.plist`（`UserName` 取 `SUDO_USER` 或
  `--account`，绝不再回落为 root；`RunAtLoad`、`KeepAlive`）。安装器会先
  `bootout` 旧任务、把状态目录属主交还给运行用户再 `bootstrap`；`rao status/start/
  restart` 会自动探测 `system` 域并提示需要 `sudo`。找不到登录用户时直接报错，
  需从该用户 shell 执行 `sudo rao service install` 或显式 `--account <user>`。
- `rao doctor` 会提示白名单里的受保护目录（Desktop/Documents/Downloads）、
  LaunchAgent + 同网段 server，以及链路 `EHOSTUNREACH` 的本地网络隐私签名。
- **macOS 的安装、持久在线与本地网络隐私均未在本机验证**（等 CI 与真机），
  细节以 DESIGN-V2 §13.3 / §19.5 为准。

### 2.4 Windows（任务计划）

```powershell
rao join 'rao-join://…'
rao service install                # 登录时任务（当前用户，InteractiveToken，无窗口）
# 无头 executor / 无人登录：
rao service install --at startup --account "PC\rao"
```

- 任务 `rao-core` XML 位于 `~/.rao/service/rao-core.xml`（UTF-16LE BOM），经
  `schtasks /Create /XML … /F` 注册并 `/Run`；动作是
  `conhost.exe --headless node.exe dist\cli.js core --quiet --home …`。
- 设置：`ExecutionTimeLimit=PT0S`、电池上允许启动/不因切电池停止、
  `RestartOnFailure`（PT1M，最多 3 次）、`StartWhenAvailable`、
  `MultipleInstancesPolicy=IgnoreNew`。
- 停止一律用 `rao stop`（本地 API drain）；任务计划的 End 是硬终止，不适合
  优雅停止。`rao service uninstall` 会先 drain 再删任务。
- 代理软件若拦截回环请求，请把 `127.0.0.1`、`[::1]`、`localhost` 加入绕过
  名单（`rao doctor` 会检测系统代理并提示）。

### 2.5 本地界面与 MCP

- 本地 API 与 UI：只绑定回环 `127.0.0.1:9730`（同时监听 `::1`）；端口固定，
  不自动漂移；实际端口写入 `~/.rao/core/runtime.json`。`rao ui` 打开
  `http://127.0.0.1:9730/#token=<本地 API token>`（fragment 不进请求与日志），
  页面覆盖本机、节点、Goal、报告/DAG、配置、接入、日志与 Server 管理。
  「配置」页的结构化 executor 表单保存后对运行中的 executor **立即生效**（无需
  重启）；「接入」页粘贴 bundle 后立即接入并更新角色与链路；「Server 管理」页
  需要本机节点有 `admin` 角色，可看概览、节点能力、bundle（签发/复制/撤销）、
  goal 台账与审计。
- 访问远端机器的本地 UI（本地面只监听回环，不对外暴露）：用 SSH 端口转发，例如
  `ssh -L 9730:127.0.0.1:9730 user@host`（本机 9730 空闲时），再在浏览器打开
  `http://127.0.0.1:9730`；token 取自目标机 `~/.rao/core/credentials.json` 的
  `apiToken`，或先在目标机执行 `rao ui --no-open` 得到带 `#token=` 的地址。
  也可以直接在目标机 shell 登录里执行 `rao ui`（有桌面会话时自动开浏览器）。
- MCP over HTTP：`http://127.0.0.1:9731/mcp`，`Authorization: Bearer <mcp token>`
  （与本地 API token 不同）；`rao setup` 写入宿主配置，`rao mcp` 为 stdio 桥
  （转发到 9731，死亡时 `exit(3)`）。两端口都只接受回环 Host，且校验 Origin。
- 工具环境：服务拉起的进程拿不到登录 shell 的 PATH；`rao service install`、
  `rao join`、`rao env refresh` 会把当前 shell 的 PATH（Windows 加 PATHEXT）
  写入 `~/.rao/core/env.json`，executor 子进程一律使用该快照（`executor.env`
  可覆盖）。
- token 轮换：`rao token rotate` / `rao token rotate --mcp`（运行中 core 立即生效）。

---

## 3. 从零走一遍（独立 server + 节点 + UI）

1. 在服务器上初始化并常驻 `rao server`（§1）。保存 `server init` 打印的
   admin bundle。
2. 在管理员笔记本（装好 `rao` 与 `rao setup`）：

   ```bash
   rao join '<server init 的 admin bundle>'
   rao service install                 # 或先 rao start 调试
   rao ui                              # 浏览器打开本地 UI
   ```

3. 在浏览器「Server 管理」页（经加密链路发管理帧，要求本机节点是 `admin`）：
   - 为执行节点签发 bundle（例如 `exec-box`，角色 `execute`）；
   - 为另一台发起节点签发 bundle（例如 `init-box`，角色 `initiate`，需要时加
     `admin`）；也可在服务器上用 `rao server bundle --node … --roles …`。
4. 在 `exec-box` 上：

   ```bash
   rao join '<exec bundle>'
   # 编辑 ~/.rao/core/config.json 设置 executor.workspace.allow / default 等
   rao service install
   rao doctor
   ```

5. 回到管理员笔记本 UI：节点页应显示 `exec-box` 在线；Goal 页选择它，派发
   简单命令（如 `echo hello`），详情页实时显示 SSE 事件与结果。
6. 撤销节点：在 UI「Server 管理」页点撤销（或
   `rao server revoke <nodeId>`）；其链路立即断开，再派发会得到 `NODE_OFFLINE`。
   若该机器仍要用，需签发新 bundle 并重新 `rao join`（同一 nodeId 重新登记会
   接受新公钥并清除 revoked）。

---

## 4. 命令行速查

| 命令 | 说明 |
|---|---|
| `rao core [--home <dir>] [--quiet]` | 前台运行 core（每台机器一个，单实例） |
| `rao start` / `stop` / `restart` / `status` | 管理 core；`--role server` 管理 server 服务 |
| `rao join <bundle> [--yes]` | 接入 server（写身份/配置；一次性 token） |
| `rao service install [options]` | 安装常驻：`--role node\|server`、`--at logon\|startup`、`--account`、`--home`、`--data-dir`、`--config`、`--task-name`、`--dry-run` |
| `rao service uninstall [options]` | 停止并移除服务；先 drain 节点 core；数据保留 |
| `rao ui [--no-open]` | 打开本地 UI（遵守 autoStart/managedBy 边界） |
| `rao doctor` | 本地 Agent + 配置/凭据/core/链路/环境/平台检查；fail 退出 1 |
| `rao run --device <nodeId> 'cmd'` | 经 core 派发单条 shell goal 并等终态 |
| `rao mcp` | stdio → `127.0.0.1:9731/mcp` 桥 |
| `rao env refresh` | 刷新工具环境快照 |
| `rao token rotate [--mcp]` | 轮换本地 API / MCP token |
| `rao migrate [--runs <dir>] [--devices <file>]` | v1.1.x → v2 状态迁移（幂等） |
| `rao server init\|status\|nodes\|bundle\|revoke\|admin-reset\|audit` | 独立 server 初始化与管理；`rao-server` 等价入口，`rao registry` 旧别名 |
| `rao setup` / `rao uninstall` | 注入/回滚 Agent 宿主的 MCP 配置与 Skill |

`rao server bundle --node <id> --roles execute,initiate,admin [--ttl-sec N]`：
bundle 文本写到 stdout（只显示一次），说明写 stderr。默认 TTL 24 小时、单次
使用、绑定 nodeId。

---

## 5. 排障

先运行 `rao doctor`（节点）或检查服务与审计：

- **配置错误**：`config.json`/`server.json` 解析失败会打印文件名、行列与键路径；
  core 拒绝启动，不回退默认值。
- **core 未运行 / 版本不匹配**：`rao start`/`rao restart`；CLI 比运行中 core 新
  或主版本不同时写操作会被拒绝并提示 `rao restart`。
- **端口被占用**：localPort 9730 / mcpPort 9731 固定不漂移；core 启动发现被
  非 rao 程序占用会退出并说明。Windows 保留端口段（`netsh int ipv4 show
  excludedportrange protocol=tcp`）若覆盖 9730/9731，doctor 会警告。
- **链路不通**：`rao status` 看 `link=` 与 `lastError`；确认服务器 TCP 9700
  可达、NTP/时钟大致正确（bundle 过期按本地时钟判断）、server 没有撤销该节点
  （撤销后状态为 `revoked`，需新 bundle）。
- **Windows 代理**：系统代理未绕过回环会让本地 UI/MCP 请求被代理；把
  `127.0.0.1`、`::1`、`localhost` 加入绕过列表。
- **Windows 任务计划被改动**：`rao doctor` 检查 XML 的 PT0S/电池/Restart 等
  设置；重新执行 `rao service install` 覆盖。
- **Linux linger**：`loginctl show-user $USER -p Linger`；为 `no` 时执行
  `sudo loginctl enable-linger $USER`。
- **macOS 本地网络隐私**：同网段 `EHOSTUNREACH` 而回环与外网可达 → 检查
  TN3179 放行范围；`rao doctor` 给出提示。受保护目录作 workspace 会被系统拒绝
  访问，doctor 会警告。
- **`claude` 后端**：`executor.agents` 默认只有 `builtin`；需显式加入
  `"claude"` 且机器上已安装并完成 Claude Code 登录/认证。
- **日志**：`~/.rao/core.log`、`journalctl --user -u rao-core`、server 的
  `audit.log`；日志与普通 API 响应均脱敏（bearer、join bundle、密钥）。

---

## 6. 从 v1.1.x 迁移

v2.0.0 不兼容 v1 节点（server 拒绝 v1 注册并返回 `LINK_VERSION_UNSUPPORTED`）。
按维护窗口执行（DESIGN-V2 §18）：

1. 停止 v1 控制机/设备进程，备份 `~/.rao`。
2. 在控制机/服务器运行 `rao migrate [--runs <dir>] [--devices <config/devices.json>]`：
   - 节点 `node-key.json` → `core/credentials.json`（丢 `enrollmentToken`）；
   - `registry-noise/` → `server/server-key.json`，`nodes-noise/` →
     `server/nodes.json`（保留 revoked/createdAt）；`master-token`、
     `nodes.json`、daemon 文件丢弃；
   - `~/.rao/goals` 只搬终态记录；`--runs` 导入 v1 runs 里终态 goal（`origin: null`）；
   - `--devices` 只列出将被丢弃的 SSH 设备清单与后续接入提示，不改文件。
   - 幂等；不覆盖已存在的 v2 身份/密钥。会提示删除 `config/devices.json`
     （含明文密码，迁移后无用途）。
3. 部署 `rao server`（§1），用 admin bundle 接入管理员节点，签发新 bundle。
4. 每台设备升级 `rao` 到 2.x，`rao join <bundle>` 后 `rao service install`；
   在审计里确认所有预期节点都已登记，旧的 v1 设备不会再出现。

---

## 7. 卸载

```bash
rao service uninstall            # 节点：先 drain core，再移除单元/plist/任务；数据保留
sudo rao service uninstall --role server   # server 服务（Linux/macOS 需 root）
rao uninstall                    # 回滚 Agent 宿主的 MCP 注入与 Skill
# 可选：删除数据（确认已备份 server-key.json / nodes.json / bundles.json）
#   rm -rf ~/.rao（节点）；/var/lib/rao 与 /etc/rao（server）
```

Windows 上 `rao service uninstall --role server` 同时删除防火墙规则
`rao server 9700`。

---

## 附录：端口、路径与数据

| 项 | 值 |
|---|---|
| server 链路 | TCP 9700（`rao-link/2`，Noise_IK v2；只监听此端口） |
| 节点本地 API + UI | `127.0.0.1:9730`（与 `[::1]:9730`） |
| 节点 MCP over HTTP | `127.0.0.1:9731/mcp`（与 `[::1]:9731`） |
| 节点状态 | Linux/macOS `~/.rao`，Windows `%USERPROFILE%\.rao` |
| server 系统级 | Linux/macOS 配置 `/etc/rao/server.json`、数据 `/var/lib/rao`；Windows `%ProgramData%\rao` |
| 运行用户 | 节点：登录用户（systemd 用户单元 / LaunchAgent 或 LaunchDaemon / 任务计划指定账户）；server：专用用户 `rao`（macOS 需预建）或 Windows `SYSTEM` |
| 凭据权限 | POSIX 0600（`credentials.json`、`server-key.json`、`local-admin.token`）；Windows profile ACL / server `icacls` 收紧 |
| 环境变量 | 只有 `RAO_STATE_DIR` 可重定向节点状态目录（测试/隔离）；其余全部走 JSON 配置 |
