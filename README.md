# rao — Remote Agent Orchestrator

跨 Agent 远程编排工具：每台机器运行一个常驻 `rao core`，经独立的 `rao server`
（裸 TCP 上的 Noise_IK 加密链路）互相发现与路由；本地 Agent（ZCode / Claude Code）
通过本机 HTTP MCP 或浏览器里的本地 UI 把目标**并行派发**到持有 `execute` 角色的
节点上执行，可恢复、可审计。产品定位与边界见 [docs/PRODUCT.md](docs/PRODUCT.md)；
设计见 [docs/DESIGN-V2.md](docs/DESIGN-V2.md)；从零部署见
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

- 当前版本：**2.1.0**（里程碑版本，tag `v2.1.0`；`src/version.ts` 为唯一版本来源）
- 运行时要求：Node.js **≥ 20.19.0**（`engines`；三平台一致）
- 测试：**296 个用例**（单元 / 编排 / 引擎 / 链路 / 服务端 / 本地 API 与 MCP /
  安装器 / doctor / 审计 / Agent 注入与 Skill 契约 / Web 组件）+ 三个真实进程闸门
- 许可：MIT
- 仓库不变量（agents & contributors 必读）：[AGENTS.md](AGENTS.md)

## v2 架构

```
              ┌────────────────────────────┐
              │        rao server          │  独立部署，对外只监听 TCP 9700
              │ 注册 / 路由 / 授权 / 台账    │  无密码、无 SSH、无公网 HTTP 面
              │ bundle 签发 / 撤销 / 审计    │  不持有任何节点私钥
              └───────▲────────────▲───────┘
         rao-link/2   │            │   rao-link/2（Noise_IK v2）
              ┌───────┴────┐  ┌────┴───────────┐
              │ rao core A │  │  rao core B    │  每台机器一个 core 进程
              │ initiate   │  │  execute       │  本地 API 9730 + UI、MCP 9731
              │ admin      │  │  executor      │
              └────────────┘  └────────────────┘
                   ▲ ZCode / Claude Code / 浏览器
```

- **节点角色位**（三档正交、只能由管理员经 join bundle 授予）：
  `execute`（本机 executor 接收并执行 goal，受执行策略约束）、
  `initiate`（可派发 goal 并接收事件）、`admin`（可经链路发管理帧管理 server）。
- **`rao core`**：单实例常驻进程。托管本地 API（`127.0.0.1:9730`）、本地 UI
  （`dist/web`，免 token 的静态页面，API 走 Bearer；「配置」页可结构化编辑
  executor 策略并**保存即生效**，「Server 管理」页经链路管理节点/bundle/台账/
  审计）、MCP over HTTP
  （`127.0.0.1:9731/mcp`，独立 MCP token）与一条到 server 的加密链路。端口
  9730/9731 固定不漂移；实际端口写入 `core/runtime.json`。
- **`rao server`**：独立部署的注册/路由/管理服务。只接受 `rao-link/2`
  （Noise_IK v2，prologue 绑定 nodeId）；首次登记凭一次性 join bundle token
  （server 只存 sha256），之后公钥必须与登记一致；`confirm` 帧确认后才 `ready`
  并替换旧连接；撤销立即断链并拒绝再注册。管理走链路管理帧（`admin` 节点）或
  回环 + `local-admin.token`（机上 CLI），server 不开放管理 HTTP 端口。
- **executor 在 core 内**：直接使用 `src/runtime/rda.mjs` 的 `GoalEngine`；
  六步执行策略在 `src/core/policy.ts` 强制（发起方白名单、backend、
  ensureWorkspace、workspace 存在与白名单、ensureWorkspace.path、步骤路径字段）。
  **workspace 白名单只是防误派发的守卫，不是沙箱或隔离**。
- **生命周期**：派发即落盘（`state/goals/<id>.json`），core 重启后只 attach 不
  重发；执行端重启把运行中的记录合成为 `failed` + `EXECUTOR_RESTARTED`；
  `rao stop/restart` 走 drain（等待运行中 goal，超时取消并回收整棵进程树）；
  版本握手拒绝偏斜的写操作。
- **无密码模型**：没有密码、cookie、CSRF；SSH 传输、配对码、`config/devices.json`
  与 `rda_daemon.mjs` 在 v2 已移除。v1.1.x 用户可先用 `rao migrate` 迁移状态。

## 快速开始

### 1. 独立 server

```bash
rao server init --admin-node admin-laptop --public-host rao.example.com:9700
# 生成 server-key.json（必须备份）、local-admin.token 与首张 admin bundle（只显示一次）
rao server                        # 前台；或按 DEPLOYMENT.md 安装为系统服务
rao server status | nodes | audit # 机上管理 CLI（回环 + local-admin.token）
rao server bundle --node exec-box --roles execute   # 签发 join bundle
rao server revoke <nodeId>        # 立即断链并拒绝再注册
```

### 2. 节点（每台机器）

```bash
rao join 'rao-join://…'           # 写入核心身份、server pin/地址与角色（token 单次）
rao start                         # 后台启动 core（或前台 rao core）
rao status                        # 版本、端口、节点、链路、goal
rao ui                            # 打开本地 UI（#token= 只在 fragment 里）
rao service install               # 安装为常驻服务（Linux systemd 用户单元 / macOS launchd / Windows 任务计划）
rao doctor                        # 诊断：配置、凭据、core、链路、环境快照与平台检查
```

带 `execute` 角色的节点先在 `~/.rao/core/config.json` 配置
`executor.workspace.allow` / `default` 等；白名单为空时所有 goal 都会被拒绝
（`WORKSPACE_DENIED`）。

### 3. 接入 Agent 宿主

```bash
rao setup                         # 检测 ZCode / Claude Code 并注入 MCP 配置与 Skill
rao run --device <nodeId> 'echo hello'   # 不接宿主也能经 core 派发并等终态
```

MCP 端点固定为 `http://127.0.0.1:9731/mcp`（`Authorization: Bearer <mcp token>`）；
`rao mcp` 是 stdio 转发桥，桥内不构造编排器。`rao token rotate [--mcp]` 轮换本地
token。

## 常用命令

| 命令 | 作用 |
|---|---|
| `rao setup` / `rao uninstall` | 注入 / 回滚 Agent 宿主的 MCP 配置与 Skill |
| `rao core [--home <dir>]` | 前台运行 core（每台机器一个） |
| `rao start` / `stop` / `restart` / `status` | core 生命周期；`--role server` 操作 server 服务 |
| `rao join <bundle> [--yes]` | 用 join bundle 接入 server |
| `rao run --device <id> <cmd>` | 经 core 派发单条 shell goal 并等待终态 |
| `rao ui [--no-open]` | 打开本地 UI |
| `rao service install` / `uninstall` | 三平台常驻服务安装 / 卸载（`--role node\|server`、`--dry-run`） |
| `rao doctor` | 本地 Agent + 配置/凭据/core/链路/环境/平台检查 |
| `rao env refresh` | 把当前 shell 的 PATH（Windows 加 PATHEXT）写入工具环境快照 |
| `rao token rotate [--mcp]` | 轮换本地 API / MCP token |
| `rao migrate [--runs <dir>]` | v1.1.x → v2.x 状态迁移（幂等） |
| `rao mcp` | MCP stdio 桥，转发到 `127.0.0.1:9731/mcp` |
| `rao server …`（`rao-server` 入口、`rao registry` 别名） | 独立 server 与管理命令 |

## MCP 工具（9 个，签名不变）

| 工具 | 作用 |
|---|---|
| `devices_list` | server 目录中的节点 + 在线与执行能力 |
| `remote_dispatch` | 向多个节点并行派发 goal（必须带 `operationId`） |
| `remote_status` | 按 goal / 设备查进度（跨进程回载持久化记录） |
| `remote_steer` | 中途纠偏（`skip:<stepId>` / `run:<command>`）或回应 ask（幂等） |
| `remote_cancel` | 取消 goal（幂等） |
| `remote_collect` | 等待完成并聚合报告（默认等 25 秒，未完成以 `pending` 列出） |
| `remote_dispatch_dag` | 跨设备 DAG 依赖编排（幂等） |
| `remote_dag_status` | DAG 节点状态 |
| `remote_reports` | 历史报告 list / get / diff |

幂等语义见 AGENTS.md §5：变更型操作必须带 `operationId`；同 key 同参得同回执，
同 key 异参拒绝（`OPERATION_ID_CONFLICT`）；回执持久化在 `state/ledger.json`
（24 小时 TTL）。

## 配置与状态

JSON 配置，无环境变量凭据（只有 `RAO_STATE_DIR` 可重定向状态目录，供测试与
隔离部署）。节点默认在 `~/.rao/core/config.json`：

```json
{
  "node": { "name": "exec-box", "roles": ["execute"] },
  "server": { "url": "rao.example.com:9700" },
  "executor": {
    "workspace": { "allow": ["~/work"], "default": "~/work" },
    "initiators": "*",
    "agents": ["builtin"],
    "claudeAutoApprove": false,
    "ensureWorkspace": false,
    "maxConcurrentGoals": 2,
    "env": {}
  },
  "core": { "localPort": 9730, "mcpPort": 9731, "autoStart": true, "managedBy": "none", "drainTimeoutSec": 60 }
}
```

- 节点凭据：`~/.rao/core/credentials.json`（节点私钥、server pin、本地 API 与
  MCP token；POSIX 0600，Windows 位于用户 profile / 安装器收紧 ACL）。
- 节点状态：`~/.rao/core/`（config/credentials/env/runtime）、`~/.rao/core.log`、
  `~/.rao/state/`（goals、dags、reports、ledger、exec）。
- server 状态：默认 `~/.rao/server/`（`server-key.json`、`nodes.json`、
  `bundles.json`、`local-admin.token`、`audit.log`、`server.json`）；系统级安装为
  Linux/macOS `/etc/rao/server.json` + `/var/lib/rao/`，Windows
  `%ProgramData%\rao\`。
- 执行策略默认值全部取保守一侧；完整键与 server 配置见 DESIGN-V2 §12。

## 开发与测试

```bash
npm install                # Node ≥ 20.19.0
npm run typecheck          # tsc --noEmit + tsc -p web/tsconfig.json
npm run build              # tsc + 拷贝 runtime .mjs + vite build + CSP 构建检查
npm test                   # vitest run（296 用例，含 web 组件测试；无外部网络）
node scripts/core-verify.mjs     # 真实 core 进程闸门（单实例、本地面守卫、MCP、桥、drain、UI 静态托管）
node scripts/cli-verify.mjs      # CLI 生命周期、token、自动拉起、版本握手
node scripts/cluster-verify.mjs  # server init/bundle/join/两个 core/run/硬杀恢复/revoke/audit
```

测试纪律见 [docs/TEST-POLICY.md](docs/TEST-POLICY.md)：L1–L5 不访问外部网络或真实
设备，不写真实 `~/.rao`，不触发 core 自动拉起。CI 在 Ubuntu / Windows / macOS 三个
平台上跑 Node 20.19.0 的 typecheck、build、测试与三个闸门
（`.github/workflows/ci.yml`）。

Skill 源文件是 `src/data/skills/cross-device-orchestrator/SKILL.md`（`rao setup`
注入到 ZCode / Claude Code）。修改 MCP 工具名/签名、幂等或等待语义、错误码、节点
模型、执行模式或安全规则时，必须在同一提交更新该 Skill；`tests/agents.test.ts`
会校验 Skill 与 9 个 MCP 工具清单一致（AGENTS.md §9）。

## 文档

[PRODUCT.md](docs/PRODUCT.md)（定位/边界）·
[DESIGN-V2.md](docs/DESIGN-V2.md)（v2 架构方案与各阶段实施记录）·
[DESIGN.md](docs/DESIGN.md) / [PROTOCOL-NODE.md](docs/PROTOCOL-NODE.md)（v1 协议背景）·
[DEPLOYMENT.md](docs/DEPLOYMENT.md)（部署手册）·
[TEST-POLICY.md](docs/TEST-POLICY.md)（测试政策）·
[DEVLOG.md](docs/DEVLOG.md)（开发日志）
