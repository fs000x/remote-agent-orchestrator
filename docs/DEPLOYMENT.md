# rao 部署手册（v2.0.0）

> **v2.0.0 是硬切换**：没有密码，没有 SSH 传输，没有 `config/devices.json`
> 与 `rda_daemon.mjs`。每台机器装一个 `rao` 包（Node ≥ 20.19），用一张
> `rao-join://` bundle 接入 `rao server`。完整设计见
> [DESIGN-V2.md](DESIGN-V2.md)；仓库不变量见 [../AGENTS.md](../AGENTS.md)，
> 测试政策见 [TEST-POLICY.md](TEST-POLICY.md)。
>
> 下文「v2 快速上手」是现行部署方式。**§0–§10 是 v1（SSH / daemon / 配对）
> 的归档文本**，其中的 SSH 设备、配对码、`config/devices.json` 在 v2 已移除；
> 三平台安装器等 P3 会重写其余章节。

## v2 快速上手

### 服务端（独立部署的 `rao server`）

```bash
rao server init --admin-node admin-laptop --public-host rao.example.com:9700
#   -> 生成 server-key.json（身份根，必须备份）、local-admin.token、首张 admin bundle（只显示一次）
rao server                      # 前台；对外只监听 9700（配置见 <data-dir>/server.json）
rao server status | nodes       # 经回环 local-admin 连接；输出 JSON
rao server bundle --node macbook-executor --roles execute   # 签发 bundle（只显示一次）
rao server revoke <nodeId>      # 立即断链 + 拒绝再注册
rao server admin-reset <nodeId> # 吊销并重新签发 admin bundle
rao server audit --n 50         # 审计（JSON Lines，10 MB × 5）
```

状态目录默认 `~/.rao/server/`（`--data-dir` 可改；系统级安装由服务定义里的
`--config` 指向 `/etc/rao/server.json`，数据在 `/var/lib/rao`）：

```
server-key.json       X25519 静态密钥（身份根）
nodes.json            nodeId → roles / pub / createdAt / lastSeen / revoked / remoteVersion
bundles.json          bundleId → nodeId / roles / tokenHash(sha256) / exp / usedAt —— 不存明文 token
local-admin.token     本机管理 CLI 凭据（只接受回环连接）
audit.log             JSON Lines，10 MB 轮转 × 5
server.json           link.bind（默认 0.0.0.0:9700）/ publicAddress / status / bundle.ttlSec
```

### 节点（每台机器一个 `rao core`）

```bash
rao join 'rao-join://…'         # 写入 nodeId / 角色 / 节点私钥 / server pin 与地址；token 单次使用
rao start                       # 后台启动 core（或前台 rao core）；也可 rao restart
rao status                      # 版本、端口、节点、链路（live/conflict/revoked）、goal
rao env refresh                 # 把当前 shell 的 PATH（Windows + PATHEXT）写进 core/env.json
rao run --device <nodeId> 'cmd' # 经 core 派发并等到终态
rao restart                     # drain（等进行中的 goal 结束，默认 60 s，超时取消）后以当前版本重启
rao stop                        # drain 并停止
rao mcp                         # MCP stdio 桥：转发到 127.0.0.1:9731/mcp（不自动拉起已由 service 托管的 core）
rao token rotate [--mcp]        # 轮换本地 API token / MCP token（运行中的 core 立即生效）
rao migrate [--runs <dir>]      # v1.1.x 状态迁移（幂等）：身份、server 密钥、节点登记、终态记录
```

- 角色位（只能由管理员经 bundle 授予）：`execute`（core 内 executor 执行 goal，
  受六步执行策略约束：initiator 白名单、backend、ensureWorkspace、workspace 白名单
  与存在性、ensureWorkspace.path、步骤路径字段）、`initiate`（派发 goal、接收
  事件）、`admin`（经链路发管理帧）。
- 带 `execute` 角色的机器：接入后编辑 `~/.rao/core/config.json` 的
  `executor.workspace.allow` / `default` / `initiators` / `agents` 等；白名单为空
  时所有 goal 都被拒绝（`WORKSPACE_DENIED`）。**白名单不是沙箱**，它只防派错
  目录与误派机器。
- 本地面（只绑回环）：`127.0.0.1:9730` 本地 API + 本地 UI，`127.0.0.1:9731`
  MCP over HTTP（`Authorization: Bearer <mcp token>`；`core/credentials.json`
  里两个 token 是两个值）。端口固定不漂移，实际端口写在 `core/runtime.json`。
- 链路：`rao-link/2`（Noise_IK v2，prologue 绑定 nodeId；token 只在加密载荷里；
  新连接 `confirm` 帧后才 `ready` 并替换旧连接；被替换的一侧 10 分钟不重连；
  注册后 15 秒 ping / 45 秒无 pong 重拨；发送计数到 2^31 前主动重连）。
- 重启恢复：派发即落盘（`state/goals/<id>.json`）；core 重启后对进行中的 goal
  只做 attach，绝不重发；执行端重启后其 `state/exec/<id>.json` 里 running 的记录
  合成 `failed` + `EXECUTOR_RESTARTED`，由 attach 取到。
- 验证闸门（不需要真机；进三平台 CI 的只有前两个与本机闸门）：
  `node scripts/core-verify.mjs`、`node scripts/cli-verify.mjs`、
  `node scripts/cluster-verify.mjs`（真实进程：init → bundle → join → 两 core →
  run → 硬杀恢复 → revoke → audit）。

## 0. 概念与拓扑（v1 归档）

```
控制机（ZCode / Claude Code 所在）
  rao CLI ──安装/配置──▶ ~/.zcode、~/.claude 注入（MCP + Skill）
  rao mcp（MCP server，会话启动时拉起）
        ├── SSH Transport ──▶ 远程设备 A（rda_daemon.mjs 或一次性 rda.mjs）
        └── 节点主控 :9700 ◀── 远程设备 B（daemon 主动拨出注册，transport=node）
```

两种接入方式任选（也可并存）：

| 方式 | 方向 | 适合 |
|---|---|---|
| **SSH**（默认） | 控制机 → 设备 | 设备可被控制机 SSH 直达（局域网/跳板机） |
| **节点模式** | 设备 → 控制机（拨出） | 设备在 NAT/防火墙后、SSH 不可达；或设备主动纳管 |

---

## 1. 控制机准备

### 1.1 依赖（控制机）

- **Node.js ≥ 18**（唯一运行时依赖；rao 本身零第三方运行时依赖，
  仅 npm 安装的打包依赖）
- 想接入的 Agent 宿主：ZCode 桌面端，或 Claude Code
- （SSH 模式）能 `ssh user@device` 登录设备（密码认证即可）

### 1.2 安装 rao

```bash
# 方式 A：发行包（推荐给最终用户）
npm install -g rao

# 方式 B：源码开发态
git clone <repo> && cd remote-agent-orchestrator
npm install
npm run build
npm link          # 全局 rao / rao-relay 命令
```
验证：

```bash
rao --version        # 应输出 rao 1.1.3
```

> 源码开发态（未 `npm link`）下，把下文所有 `rao` 替换为 `node dist/cli.js`
> （在仓库根目录执行）。

---

## 2. 远程设备准备（需要 Node >= 18）

在每台设备上确认：

```bash
node --version    # 需 ≥ 18（daemon/rda 为零依赖 .mjs，无需安装任何包）
uname -sm            # Linux/macOS
whoami; hostname     # 记下用户名与主机名（节点模式下主机名 = 节点 id）
```

可选（只有想用「agent 模式」时才需要）：`gcc/make` 等常规工具链。

**不需要预装任何东西**：rao 会在首次派发前自动把运行时（rda.mjs / protocol.mjs /
rda_daemon.mjs / noise.mjs）经 SFTP 上传到设备的 `rdaDir`（默认 `$HOME/.rao/runtime`）。

---

## 3. 配置设备

### 3.1 交互式添加（推荐）

```bash
rao devices add
```

依次输入：设备 id（如 `dev-a`）、主机、端口、SSH 用户、密码、workspace 绝对路径。
写入 `config/devices.json`（已 gitignore）。

### 3.2 或手工编辑 `config/devices.json`

```jsonc
{
  "settings": {
    "transportMode": "auto",          // auto | spawn | daemon
    "rdaDir": "$HOME/.rao/runtime",   // 可被单设备 rdaDir 覆盖
    "runsDir": "runs",
    "masterPort": 9700                // 节点主控端口
  },
  "devices": [
    {
      "id": "dev-a",
      "host": "192.168.1.50", "port": 22, "user": "alice",
      "workspace": "/home/alice/project",
      "rdaDir": "/home/alice/.rao/runtime",
      "maxConcurrentGoals": 2,
      "auth": { "type": "password", "password": "your-password" }
    }
  ]
}
```

**凭据链**：OS keyring（可选依赖 npm 包 `keyring`）→ 配置文件 `auth.password`。
keyring 未安装时直接读配置文件即可（推荐；公钥绝不安装，认证只走密码）。

### 3.3 验证设备可用性

```bash
rao devices list     # online=True，creds=True
rao doctor
```

`rao doctor` 应显示：

```
=== 本地 Agent ===
  zcode    installed=True injected=...
  claude   installed=True injected=...
=== 设备 ===
  dev-a    online=True auth=True
    RDA 运行时: 就绪            # 首次可能显示"缺失"，派发时会自动补部署
    远端 Agent: ['zcode-server']  # 或 ['/usr/bin/claude', 'zcode-server']
```

---

## 4. 首次真机跑通（不接 Agent，先用 CLI 验证）

```bash
rao run --device dev-a "uname -a && df -h /home | tail -1"
```

预期输出：

```
[rao] status: success
[rao] summary: all steps ok
[out] Linux ... 
```

这一步会完成：自动上传远端运行时 → 启动 daemon（或 spawn）→ 执行命令 → 回收结果。
**若此步成功，SSH 链路、凭据、运行时部署全部就绪。**

---

## 5. 接入 Agent 宿主（MCP + Skill）

### 5.1 注入

```bash
rao setup
# 或只给指定宿主：rao setup --agents zcode,claude
```

它做三件事（写前自动备份到 `~/.rao/backups/`，可回滚）：

1. 在 `~/.zcode/cli/config.json`（`mcp.servers`）或 `~/.claude.json`
   （`mcpServers`）写入 MCP 条目：`node <安装目录>/dist/cli.js mcp`
2. 部署 Skill 到 `~/.zcode/skills/` 或 `~/.claude/skills/`
3. 写 `~/.rao/manifest.json`（回滚依据）

### 5.2 生效

**重启宿主会话**（新开一个对话即可）。验证：ZCode「设置 → MCP」应显示
`remote-agent-orchestrator` 已连接、工具数 9。

### 5.3 使用

在会话中自然语言派发，例如：

```
在 dev-a 上检查项目构建产物并收集最近 50 行日志
```

主 Agent 会走：`devices_list` → 写计划 → `remote_dispatch` → `remote_status`
→ `remote_collect`，Skill 会强制它按「executor 不是 Agent」的规则拆解命令级步骤。

> **注意**：由协议/手机端创建的会话可能不加载用户级 MCP 配置（宿主行为）。
> 这类会话可直接用 §4 的 `rao run`，它不依赖 MCP。

---

## 6. 升级到 agent 模式（远端 Claude 托管，可选）

executor 模式只执行「你写好的步骤」；若想让远端自主完成开放性目标，需要在
设备上安装 Claude Code。

### 6.1 安装 Node（若无合适的 Node）

设备上检查 `node -v`（需 ≥ 18，建议 20）：

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v && npm -v
```

macOS：`brew install node`（或官方安装包）。

### 6.2 安装 Claude Code

```bash
sudo npm install -g @anthropic-ai/claude-code
claude --version
```

> 权限说明：NodeSource 的全局前缀在 `/usr/lib`，需 `sudo`。

### 6.3 认证：二选一

**A. 订阅账号 OAuth（交互一次）**

```bash
ssh user@device
claude        # 按提示在浏览器完成授权；凭据持久保存在设备
```

**B. API 模式（推荐给服务器/无人值守）**

写 `~/.claude/settings.json`：

```json
{
  "env": {
    "ANTHROPIC_API_KEY": "sk-...",
    "ANTHROPIC_BASE_URL": "https://your-anthropic-compatible-endpoint",
    "ANTHROPIC_MODEL": "your-model-id"
  }
}
```

```bash
chmod 600 ~/.claude/settings.json
```

> BASE_URL 必须提供 **Anthropic Messages 协议**（不是 OpenAI 格式；需要网关转换）。
> MODEL 必须与网关侧模型 id 完全一致。

冒烟：

```bash
cd ~ && claude -p "只回复两个字：成功"
```

### 6.4 在 rao 中使用

```jsonc
{
  "agent": "claude",              // 整目标托管
  "objective": "把当前目录的构建跑通并修复失败用例",
  "workspace": "/home/user/project",
  "constraints": {
    "maxSteps": 40,               # 映射为 --max-turns
    "timeoutMs": 600000,          # 硬超时（到点杀进程）
    "claudeAutoApprove": True,    # headless 自主使用工具（--dangerously-skip-permissions）
    "forbidden": ["git push"]     # 软约束（注入 system prompt）
  }
}
```

在会话里最简说法：

```
在 dev-a 上把构建跑通并修复失败用例（用远端 Claude 自主执行）
```

---

## 7. 节点模式（设备主动拨入）

适合设备无法被 SSH 直达的场景。

### 7.1 主控侧（独立 Registry 进程）

> v1.1 起 Registry 是**独立服务端**（`rao registry`），不再内嵌在 `rao mcp` 中。
> `rao mcp` 只承担 INITIATOR 职能（拨入 Registry）。

在本机或常开机器上启动：

```bash
rao registry --port 9700              # 节点链接（0.0.0.0）
rao registry --port 9700 --web 9701   # 附带只读状态页（默认仅本机可访问）
```

`devices.json` 里 INITIATOR 通过 `settings.registry` 指向该端点（默认
`127.0.0.1:9700`）。Registry 有**两把互不通用的令牌**（v1.1.9 起分开）：

| 文件 | 用途 | 给谁 |
|---|---|---|
| `~/.rao/master-token` | 注册令牌（文件名沿用旧版）：节点注册时出示 | 下发给每个节点（`--token` / 配对响应） |
| `~/.rao/admin-token` | 管理令牌：`pair-create` / `node-revoke` / `node-restore` | **只留在 Registry 所在机器**，不要下发 |

管理类命令只接受**回环来源 + 管理令牌**，所以 `rao pair` / `rao revoke` 必须在
Registry 所在机器上执行（`--registry` 填 `127.0.0.1:<port>`）。两把令牌都在
Registry 首次启动时自动生成（0600）。

> v1.1.9 之前 `rao pair` 用的是注册令牌——而注册令牌每个节点都持有，等于任何
> 节点都能给自己签发 initiate 角色。升级后请重新分发：设备只拿注册令牌。

### 7.2 设备侧

先把运行时放上设备（任一方式）：

```bash
# A. 从控制机推送（一次性，需设备已在 devices.json）：直接派发任意 goal，
#    provision 会自动上传 src/runtime/*.mjs
# B. 或手工拷贝 src/runtime/ 的四个文件（rda.mjs / protocol.mjs /
#    rda_daemon.mjs / noise.mjs）到设备 ~/.rao/runtime/
```

在设备上启动节点（拨出）：

```bash
cd ~/.rao/runtime
node rda_daemon.mjs start --master <控制机IP>:9700 --token <注册令牌>
node rda_daemon.mjs ping
```

### 7.3 验证

- 主控侧日志出现 `registered with master ...`；`~/.rao/nodes.json` 出现节点记录
- `rao devices list` 中自动出现该设备（`source=node`，id = 设备主机名）
- 直接派发：`rao run --device <主机名> "hostname"`

### 7.4 配对 + 端到端加密（Noise_IK，推荐）

明文注册令牌只防"陌生人注册"，不加密链路。跨公网部署请先配对：

```bash
# 控制机（rao registry 已启动；pair 是本机管理命令，读 ~/.rao/admin-token）：
rao pair --node <设备主机名>          # 打印一次性 6 位配对码（5 分钟有效）

# 设备：
node rda_daemon.mjs pair --master <控制机IP>:9700     --node-id <设备主机名> --code <配对码>
# 生成/复用设备端 Noise 静态密钥 -> ~/.rao/node-key.json
# （登记的是设备本地生成的公钥；服务端只做密钥持有登记）

# 重启节点（serve 自动读取 node-key.json，走 Noise_IK 加密链路）：
node rda_daemon.mjs stop
node rda_daemon.mjs start --master <控制机IP>:9700
```

安全语义（normative）：

- 配对码一次性、绑定 nodeId、5 分钟过期；旧密钥配对轮换后立即失效。
- Noise_IK 握手 prologue 绑定 nodeId；initiator 静态身份必须与登记公钥一致；
  握手重放（同 ephemeral 复用）与数据帧重放/篡改一律断链（fail-closed）。
- **注册 ≠ 上线**（v1.1.9）：注册成功的连接要再用会话密钥发过一帧合法数据帧，
  才成为该 nodeId 的在线链路并关闭旧连接。节点注册后立刻发一次 `ping` 作为
  这一帧。重放抓来的握手能走完注册，但没有会话密钥、产生不了合法数据帧，
  所以顶不掉在线节点的链路。
- 同一个 goalId 只属于一组「发起方 → 目标」（否则 `GOAL_CONFLICT`）；只有该
  goal 的执行端能往回发事件/回执，别的节点发来的一律丢弃。

#### 撤销节点（v1.1.9）

设备丢失或不再可信时：

```bash
rao revoke <nodeId>              # 断开其链路；该身份不能再注册（NODE_REVOKED）
rao revoke <nodeId> --restore    # 反悔：放行同一把配对密钥
```

撤销状态随登记一起持久化（`~/.rao/nodes-noise.json` 的 `revoked: true`），
Registry 重启后依然有效。被撤销的节点不会自己回来，恢复只有两条路：重新配对
（新配对码，可换新密钥），或 `--restore`。

### 7.5 盲转发 relay（双方都无法被直连时）

```bash
# 公网机器：
rao-relay --port 9900          # join 后字节原样转发，永不解密
# 主控与设备各自把拨出目标指向 relay 的 linkId（部署层面约定）
```

中继只解析每连接第一行 join JSON；其后所有字节（含 Noise 握手与密文帧）
在两端之间原样转发——中继运营者看不到任何明文。

### 7.6 排障：macOS 后台节点连不上同网段 Registry（本地网络隐私）

**症状**：macOS 节点用 `start` 拉起后注册成功。启动它的 SSH 会话退出后，
第一次写入报 `write EPIPE`，随后重连一直 `EHOSTUNREACH`；同机新开
SSH 会话里的 `nc`/`node` 一切正常。daemon 派生的子进程同样连不通，所以
`RAO_LINK_SELFHEAL` 不会触发。

**根因**：macOS 15+ 的「本地网络隐私」（Local Network Privacy，Apple
[TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)），
由内核 NECP 执行：

- 受限的是发往「本地网络地址」的流量，即广播型接口（Wi-Fi / 以太网）上
  **直连、不经路由器**的地址，外加组播/广播地址。对 TCP 只限制**出站**
  连接；经网关路由的地址、回环、入站监听/接受都不受限。
- 自动放行：launchd daemon（`/Library/LaunchDaemons`）、root 进程、从
  Terminal 或 SSH 运行的命令行工具**及其子进程**。**launchd agent
  （LaunchAgent）不在此列**。
- `start` 拉起的 daemon 起初在 SSH 会话的放行范围内。实测会话退出后
  2–3 秒内失效：已建立的 socket 被 NECP 置为 defunct（写入 `EPIPE`），
  之后新建连接被拒（`EHOSTUNREACH`）。子进程同样被拒。

**触发条件**：macOS 节点与 Registry/relay 在**同一子网**（直连）。Registry
在经路由可达的地址时不受影响。

**判定**：

```bash
# 1) 在 macOS 节点上查内核丢包原因（需本机登录或 SSH；zsh 内置了同名
#    log 命令，务必写全路径 /usr/bin/log）：
/usr/bin/log show --last 10m --style compact \
  --predicate 'eventMessage CONTAINS "reason: NECP"' | grep node:
# 出现 "tcp drop outgoing ... process: node:<pid> ... reason: NECP" → 本地网络隐私
# 2) 对照：同网段目标失败、经路由的外网目标成功 → 同一结论
```

**处置**（任选其一）：

1. **把 Registry 所在网段加入系统放行名单**（macOS 15.5+；需 sudo + 重启；
   影响整机）。键按接口类型选：有线用 `AllowedEthernetLocalNetworkAddresses`，
   Wi-Fi 用 `AllowedWiFiLocalNetworkAddresses`（`networksetup
   -listallhardwareports` 查看接口类型）：

   ```bash
   # CIDR 必须覆盖 Registry 地址（按网段写，不要写成 /32）
   sudo defaults write com.apple.network.local-network \
     AllowedEthernetLocalNetworkAddresses -array "<registry-subnet>/<prefix>"
   sudo reboot
   ```

   已实测：配置后后台节点脱离 SSH 会话持续工作，多轮 shell/claude 派发
   零断链。换网络或 Registry 换网段要同步更新。
2. **Registry 放到经路由可达的地址**（另一子网或公网 + relay，§7.5）。
   macOS 侧无需任何配置。
3. **安装为 LaunchDaemon**（`/Library/LaunchDaemons`，`UserName` 设为运行
   用户，需 sudo）。按 TN3179 属自动放行；`UserName` 场景**尚未实测**。
   **不要用 LaunchAgent**：TN3179 明确该豁免不适用于 launchd agent。
   `tmux`/`nohup` 等脱离 SSH 会话的方式同样会失去放行（`nohup` 已实测）。

> `RAO_LINK_SELFHEAL` 针对的是"子进程可达而本进程不可达"的进程级阻断；
> 本地网络隐私对子进程同样生效，开启也不会触发，不能替代上述处置。
>
> 节点模式下 `devices.json` 仍可对该设备做策略覆盖（workspace / 并发上限），
> 手工条目优先于注册信息。

---

## 8. 验收清单

| 检查 | 命令 | 期望 |
|---|---|---|
| CLI 可用 | `rao --version` | `rao 1.1.3` |
| 设备在线 | `rao devices list` | `online=True creds=True` |
| 远端运行时 | `rao doctor` | `RDA 运行时: 就绪` |
| 单命令闭环 | `rao run --device X "uname -a"` | `status: success` |
| Agent 注入 | `rao doctor` | `injected=True` |
| 会话工具 | 宿主「设置 → MCP」 | 已连接，9 工具 |
| （可选）agent 模式 | `claude -p "回复：ok"`（设备上） | 返回文本 |
| 自测 | `npm test` | `146 passed`（L1-L5 无外部网络） |
| 真机闸门 | `node scripts/device-verify.mjs` | `ALL real-device verification PASSED`（T1-T6） |

---

## 9. 运维与排障

### 9.1 远端 daemon 单实例（条件重启）

rao 在派发前会探测 daemon（`rda_daemon.mjs probe`），**仅在以下情况重启**：
运行时文件刚更新（stale）、daemon 未运行、运行中代码 hash 与本地不一致、
或 `serve` 进程数 ≠ 1。**健康且单实例时不会重启**——daemon 是 goal 宿主，
无条件重启会杀掉同设备上正在运行的 goal（v1.1.7 修复）。

若手工操作导致多实例：

```bash
pkill -f 'rda_daemon.mjs serve'
node ~/.rao/runtime/rda_daemon.mjs start
```

### 9.2 `claude CLI not found`

- 检查：设备上 `claude --version`
- Claude Code 自更新会**删除 `/usr/bin/claude` 链接**（npm 原生二进制分发）。
  rao ≥0.10 会自动回退到包内二进制
  `/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe`；
  若两者都不存在，重装：

  ```bash
  sudo npm install -g @anthropic-ai/claude-code
  sudo ln -sf /usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe /usr/bin/claude
  ```

- 顺手关闭自更新：`~/.claude/settings.json` 加 `"autoUpdates": false`

### 9.3 改了运行时但远端行为没变

daemon 常驻会保留旧内存代码。rao 通过 `codeHash`（三文件联合哈希）自动重启；
手工触发：

```bash
cd ~/.rao/runtime && node rda_daemon.mjs stop && node rda_daemon.mjs start
```

### 9.4 会话里看不到 MCP 工具

1. 确认 `rao setup` 已注入，重启宿主会话（配置在会话启动时加载）
2. ZCode「设置 → MCP」查看该条目状态与报错
3. 协议/手机端创建的会话不加载用户级 MCP：改用 `rao run`

### 9.5 节点模式连不上

- 设备侧 `nc -vz <master-ip> 9700`
- 主控防火墙放行 9700；跨公网请先建 VPN/隧道（v0.11 为 LAN 明文 + 令牌）
- 令牌不一致会回 `AUTH_FAILED`：重新 `cat ~/.rao/master-token`
- 注册被拒、消息里有 `is revoked`：该节点已被撤销。确认设备可信后
  `rao revoke <nodeId> --restore`，或重新配对。
- `rao pair` 报 `admin token mismatch` / `找不到管理令牌`：在 Registry 所在
  机器上执行，并确认那边有 `~/.rao/admin-token`（v1.1.9 起不再用注册令牌）。
- 节点日志显示 `registered with master` 但状态页是离线、派发报 `NODE_OFFLINE`：
  连接还没被确认。设备上是 v1.1.8 及更早的运行时的话，注册后要等 15 秒才发
  第一次心跳，这段时间内不可路由——升级设备上的 `src/runtime/*.mjs`（节点模式
  不会自动下发运行时，需手工更新）。
- 连接立刻被断开且没有报错：未注册的连接 10 秒内必须完成注册；单行超过
  32 KiB（注册后 1 MiB）会被 `FRAME_TOO_LARGE` 断开；同一来源 IP 最多 32 条
  并发连接（全局 1024），超出回 `RATE_LIMITED`。
- 长时间静默后派发报 `RPC_TIMEOUT`：发起端链路已死。v1.1.9 起发起端每 15 秒
  ping 一次，45 秒收不到 pong 自动重拨；更早的版本不会自愈，重启 `rao mcp`。

### 9.6 日志位置

| 位置 | 内容 |
|---|---|
| 控制机 `runs/<goalId>.json` | 每个 goal 的事件流 + result |
| 控制机 `runs/report-*.json` | collect 聚合报告 |
| 设备 `~/.rao/daemon.log` | 远端 daemon 日志 |
| 设备 `~/.rao/goals/<goalId>.json` | 远端权威事件缓冲 |

### 9.7 超时与预算

- `timeoutMs`：整体硬超时，到点强杀并保留已收事件（`status=timeout`）
- `maxSteps`：步骤预算（含重试）；claude backend 映射为 `--max-turns`
- 事件静默看门狗 90s（可配 `eventSilenceMs`）

---

## 10. 卸载与回滚

```bash
# 回滚 Agent 注入（恢复注入前备份、移除 Skill、删除 manifest 记录）
rao uninstall --agents zcode,claude

# 远端停止 daemon（可选）
ssh user@device "pkill -f 'rda_daemon.mjs serve'"

# 远端删除运行时（可选）
ssh user@device "rm -rf ~/.rao/runtime"
```

`rao uninstall` 只回滚 rao 写入的内容，不触碰你的其他配置。

---

## 附录：端口与目录速查

| 项 | 默认 |
|---|---|
| 远端 daemon 监听 | `127.0.0.1:<随机端口>`（仅回环） |
| 节点主控监听 | `0.0.0.0:9700`（settings.masterPort） |
| 远端运行时目录 | `$HOME/.rao/runtime`（settings.rdaDir / 设备 rdaDir） |
| 远端状态目录 | `$HOME/.rao/`（daemon.json / goals / master-token） |
| Registry 所在机器状态目录 | `~/.rao/`（registry-noise.json / nodes-noise.json / nodes.json / master-token 注册令牌 / admin-token 管理令牌） |
| 控制机运行记录 | `<项目>/runs/`（settings.runsDir） |
| 注入备份 | `~/.rao/backups/` |
| 注入清单 | `~/.rao/manifest.json` |
