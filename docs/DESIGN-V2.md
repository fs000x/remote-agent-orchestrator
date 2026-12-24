# RAO v2 架构方案：常驻 core + Web UI（修订版）

> 状态：**已实施。P0 作为 v1.1.9 提交（分支
> `feature/v1.1.9-p0-hardening`）；P1–P3 在分支 `feature/v2.0.0` 上提交，
> 当前版本为 **v2.1.1**（annotated tag `v2.1.1`；见 §19.14；v2.1.0 里程碑见
> §19.12）。** Windows 与 Linux 全量用例与三个进程闸门通过；真实设备上的
> Linux systemd、Windows 任务计划与浏览器 UI 流程已验证；**macOS 未验证**（等
> CI 首次运行与真机）。　起草：2026-12-13
>
> 本文是同日初版的修订版。改动来自对初版的可行性评审：补上 Windows，把 server
> 做成可独立部署的形态，并把评审发现的问题逐条落成设计。goal 语义与事件模型
> 继续沿用 `DESIGN.md`、`PROTOCOL-NODE.md`；被移除与被替代的部分见 §16、§17。
>
> 文中标「待实测」的结论都没有在真机上验证过，对应的验证排在 §19.1 的 V0。
> 各阶段的实施结果、与本文不一致之处分别由 §19.2–§19.14 记录；冲突时以实施
> 记录为准。

---

## 0. 修订摘要

| 主题 | 初版 | 修订版 | 章节 |
|---|---|---|---|
| 平台 | Windows 为非目标 | Linux、macOS、Windows 同等支持，三平台都有常驻安装器 | §13 |
| server 部署 | core 里的一个角色开关 | 独立的进程形态：系统级安装，对外只监听 9700 | §14 |
| 远程管理 | 公网 Web + 密码 + cookie，TLS 延后 | 管理经加密链路；v2.0 全程无密码、无公网 HTTP 面 | §6.5 §10 |
| workspace 白名单 | 表述为节点自限权 | 明确只是防误派发；补齐漏掉的路径字段，增加执行策略 | §3 §11 |
| 常驻进程 | 未覆盖 | 心跳、状态清理、重启恢复、drain、版本握手 | §6.3 §15 |
| 步骤终止 | 未覆盖 | 回收整棵进程树（Windows 已复现并验证修法） | §11.4 |
| 链路协议 | 沿用 v1 | 升 `rao-link/2`：token 入加密载荷、确认后才替换旧连接、台账可重建 | §6 |
| 端口 | 冲突时 +1 漂移 | 9730、9731 固定不漂移 | §5.2 |
| 运行时合并 | 并入 P2 | 后移到 v2.1；v2.0 由 core 直接 import `GoalEngine` | §16 |
| relay | 未交代去留 | 保留 | §16 |
| AGENTS.md 修订 | 只列了 5 处 | 逐条对照后的完整修订表，补上 7 处没列的冲突 | §17 |
| 配置与分发 | YAML 配置，前端栈未定 | JSON 配置；前端定为 Vite + Preact；不提供官方 Docker 镜像 | §10.4 §12 §14.4 |
| P0 实施 | — | 九项全部实现并作为 v1.1.9 提交；209 用例在 Windows 与 Linux 上全绿；Linux 真机闸门通过；macOS 未验证；与本文不一致处以 §19.2 为准 | §19.2 |
| P3 实施 | — | 本地 UI（Vite + Preact，CSP 构建检查）、`/api/join` 与 `/api/remote/*`、三平台服务安装器、`rao doctor` 平台检查、`rao ui`、`engines >=20.19.0`；Windows/Linux 262 用例 + 三闸门通过；Linux systemd/linger、Windows 任务计划、浏览器全流程已验证；macOS 未验证 | §19.5 |

---

## 1. 背景

v1.1.x 能用，但结构上有一组硬问题，且都在实际使用中暴露过。下表的代码位置
已逐条对照 v1.1.8 源码核实。

### 1.1 初版列出的问题

| # | 问题 | 代码依据 | 后果 |
|---|---|---|---|
| 1 | goal 引擎跑在 MCP 进程内 | `src/mcp/server.ts` 中构造 `Orchestrator` | MCP 退出 → goal 死，无法长期在线 |
| 2 | MCP 的 nodeId 硬编码 `hostname()` | `src/mcp/server.ts:129` | 同机两个 MCP 客户端互踢 |
| 3 | 同 nodeId 的新注册直接销毁旧连接 | `src/registry/server.ts:756` | 与 2 叠加成互踢加不断重连 |
| 4 | 管理凭据与注册令牌是同一个 | `src/registry/server.ts:634` | 任何已登记节点都能签发配对码 |
| 5 | `ledgerRoute` 不校验目标节点 | `src/registry/server.ts:307` | 任何节点可向任意 goal 注入事件 |
| 6 | `route-goal` 不校验 goalId 归属 | `src/registry/server.ts:366` | 可劫持他人 goalId |
| 7 | executor 不校验 workspace | `src/runtime/protocol.mjs:151`、`src/runtime/rda.mjs:344`、`:544` | 见 §11 |
| 8 | `rao run` 只走 SSH | `src/cli.ts:211` | 节点模式下不可用 |

### 1.2 评审新增的问题

| # | 问题 | 代码依据 | 后果 | 修复 |
|---|---|---|---|---|
| 9 | `pair-create` 在任意来源的连接上接受 | `src/registry/server.ts:631`（监听 `0.0.0.0`） | 同 4，且不限本机 | P0（§19） |
| 10 | initiator 链路没有心跳 | `src/registry/client.ts:204` | 空闲后静默断链，下次派发才失败 | §6.3 |
| 11 | goal 只在终态落盘 | `src/orchestrator.ts:599` | 进程重启时进行中的 goal 丢失 | §15.1 |
| 12 | 常驻状态只增不减 | `src/orchestrator.ts:956`、`src/registry/server.ts:131` | 长期运行内存持续增长 | §15.5 |
| 13 | 帧行长度上限未强制 | `src/protocol.ts:47` 只定义了常量 | 未认证连接可发送超长行 | §6.6 |
| 14 | 未认证连接无超时、无数量上限 | `src/registry/server.ts:516` | 空连接可无限占用资源 | §6.6 |
| 15 | 握手重放可把合法节点踢下线 | `src/registry/server.ts:756` | 重放一帧 ik1 即替换受害者的连接 | §6.2 |
| 16 | 超时步骤不回收进程树 | `src/runtime/rda.mjs:82` | Windows 上孙进程存活、goal 卡死（已复现） | §11.4 |
| 17 | 数据帧计数只有 32 位 | `src/runtime/noise.mjs:97` | 长连接回绕后 nonce 重用 | §6.3 |
| 18 | 移除 SSH 后 Windows 没有迁移路径 | 初版 §2.2 | 现有 Windows 发起端升级即不可用 | §13 |

### 1.3 macOS 的实测结论（影响安装形态）

在测试机（macOS 27.0.1 arm64，有线接口与 Registry 同 /19 网段）上确认：
后台节点脱离 SSH 会话后 2–3 秒内失去同网段连接能力，表现为 `EPIPE` 后持续
`EHOSTUNREACH`，而经路由的外网目标、回环始终正常；内核日志给出
`reason: NECP`。根因是 macOS 15+ 的**本地网络隐私**（Apple TN3179），不是 EDR。
详见 `docs/DEPLOYMENT.md` §7.6。

由此得出约束：**进程只要往同网段直连地址拨号，就必须在 TN3179 的自动放行
范围内**。这排除了「LaunchAgent 常驻」作为 executor 的无条件默认值，具体取舍
见 §13.3。

### 1.4 Windows 的现状

v1 的发起端在 Windows 上可用（测试套件本身就在 Windows 上跑），`GoalEngine`
也已经跨平台（`cmd.exe /d /s /c`、`PATHEXT`、盘符绝对路径）。缺的是常驻形态，
以及两处 Windows 上才会暴露的缺陷：进程树不回收（问题 16）、workspace 不存在时
回退到进程 cwd（§11.2）。初版把 Windows 列为非目标，同时又移除 SSH，结果是
Windows 用户升级后无路可走。

### 1.5 部署侧的复杂度

`src/runtime/*.mjs` 是为「经 SSH 推到远端、Node ≥ 18、零依赖」而存在的第二套
代码，与 TS 侧重复定义协议（`protocol.ts` 与 `protocol.mjs`），并靠
`RDA_FILES` 与 `computeCodeHash` 的一致性约束维持（AGENTS.md §2）。v2.0 不再
向远端部署运行时，但也不在这一版合并代码（§16）。

---

## 2. 目标与非目标

### 2.1 目标

1. **长期在线的发起端**：goal 生命周期不依赖任何 MCP 客户端进程，也不依赖
   core 不重启（§15）。
2. **多客户端共享**：多个 agent 会话同时操作同一台机器，共享一份状态。
3. **零 SSH 部署**：节点自行拨入 server，不需要对方可达、不需要密码。
4. **一次性接入**：管理员签发一份 bundle，节点侧粘贴一段文本即完成接入，
   不依赖 TLS。
5. **executor 自限执行范围**：由 executor 决定谁可以在哪些目录发起执行。
   这是防误派发，不是沙箱（§3）。
6. **Web 即 UI**：本地界面与 server 管理界面是同一份前端，不引入原生 App。
7. **可无头部署**：server 与节点都能在无 GUI 的服务器上以服务方式运行。
8. **三平台同等**：Linux、macOS、Windows 上 core、executor、server 的功能
   一致，差异只在安装器与进程管理。
9. **server 可独立部署**：只跑 `rao server` 的机器不需要任何用户会话，对外
   只有 9700 一个端口。
10. **可恢复**：core 或 server 重启后，进行中的 goal 能接回，或得到明确的终态。

### 2.2 非目标（本方案不做）

- 多租户、多 server、server 高可用。
- 公网直连的 HTTP 管理面（v2.1 候选，§10.5）。
- 内置 ACME。
- 官方 Docker 镜像：不发布、不测试（D21）。
- OS 级沙箱（roadmap，§11.6）。
- claude 多轮会话复用。
- SSH 传输的兼容或迁移辅助（直接移除）。
- v1 节点兼容：v2 的 server 不接受 v1.1.x 节点的注册（§6.7）。
- bundle 二维码：只提供文本。
- 客户端之间的隔离：同机 MCP 客户端共享全部 goal（§9.3）。

---

## 3. 威胁模型

这一节决定「workspace 白名单」该怎么表述，也是 §11 默认值全部取保守一侧的
依据。

| 对手 | 防护 | 依据 |
|---|---|---|
| 网络上的被动观察者 | 节点链路全程 Noise_IK；bundle token 只出现在加密载荷里 | §6.1 §7 |
| 主动中间人 | server 公钥带外 pin；对不上即 `FINGERPRINT_MISMATCH` | §7 |
| 拿到一张 bundle 的人 | token 一次性、24 小时、绑定 nodeId；登记后管理页显示节点公钥指纹供核对 | §7 |
| 同机的其他用户 | 本地面只绑回环且需 token；凭据文件 0600，Windows 为 profile ACL 或显式收紧的 ACL | §8 §9 |
| 浏览器里的第三方页面 | Bearer 而非 cookie；Host/Origin 校验；CSP；无内联脚本 | §10.2 |
| 被撤销的节点 | 拒绝名单；重连返回 `NODE_REVOKED` | §6.1 §7.5 |
| 未认证的连接 | 握手前超时、连接数上限、帧行长度上限 | §6.6 |
| 冒充合法节点的重放 | 新连接未经确认不替换旧连接 | §6.2 |

**明确不防的三件事：**

- 持有 `initiate` 角色、且在 executor 白名单内的节点：它可以在该 executor 上
  以运行 core 的用户身份执行任意命令。workspace 白名单只决定命令从哪个目录
  启动，不是隔离边界。
- 与 core 同用户的本机进程：等价于拿到凭据文件。
- executor 上的提权，以及 `claude` 后端开启后的自主行为。

因此 executor 默认关闭高风险能力（§11.5）；文档、UI、skill 不得把 workspace
白名单称为沙箱或隔离。

---

## 4. 决策记录

| # | 决策 | 说明 | 相对初版 |
|---|---|---|---|
| D1 | UI 只做 Web，不做原生 App | 原生 App 需要 sidecar 打包、签名、公证、托盘生命周期 | 沿用 |
| D2 | ~~Tauri + 托盘常驻~~ | 被 D1 取代 | 沿用 |
| D3 | macOS 按角色选安装形态 | server 用 LaunchDaemon；开发机节点用 LaunchAgent；executor 且 server 同网段时按 §13.3 的实测结果决定 | 修改 |
| D4 | 接入用 join bundle，去掉配对码 | token 只出现在加密载荷里 | 修改 |
| D5 | **v2.0 全程无密码** | 远程管理经链路完成；没有登录、cookie、CSRF、口令哈希 | 替换（初版为 TLS 延后） |
| D6 | 远程管理不依赖 SSH 隧道 | 由 D5 满足；公网直连 Web 面整体移到 v2.1 | 修改 |
| D7 | 只有一种管理员 | 管理员是持有 `admin` 角色的节点，可以登记多台机器；不做管理员分级 | 沿用 |
| D8 | 移除 SSH 传输 | 删传输层、provision、`devices.json` 密码认证、keyring | 沿用 |
| D9 | 移除配对码 | 只保留 bundle | 沿用 |
| D10 | **Windows 纳入 v2.0** | 三平台同等；差异只在安装器与进程管理 | 新增 |
| D11 | **server 是独立的进程形态** | `rao server` 系统级安装，对外只监听 9700；同机的节点经回环连入 | 新增 |
| D12 | **新增 `admin` 角色位** | 与 `execute`、`initiate` 正交，经 bundle 授予 | 新增 |
| D13 | **链路协议升 `rao-link/2`** | 确认后替换、台账重建、管理帧；goal 与事件协议仍是 `rao/1` | 新增 |
| D14 | **运行时合并后移到 v2.1** | v2.0 由 core 直接 import `GoalEngine`；合并是纯重构，不与删 SSH 捆绑 | 修改 |
| D15 | **9730、9731 固定不漂移** | 漂移会同时破坏单实例与写死 URL 的 MCP 配置 | 修改 |
| D16 | relay 保留 | 零依赖、盲转发、不依赖 SSH；server 在 NAT 后时仍然有用 | 新增 |
| D17 | 前端用 Vite + Preact | 理由与约束见 §10.4 | 新增，已确认 |
| D18 | 不做二维码 | bundle 只提供文本，省掉一个依赖 | 新增，已确认 |
| D19 | **不兼容 v1 节点** | server 拒绝 `noise-ik-v1` 注册；v1 到 v2 是硬切换，server 与全部节点在同一窗口内升级 | 新增，已确认 |
| D20 | **配置格式用 JSON** | 标准 JSON，没有注释；不引入 `yaml` 依赖；解析失败时拒绝启动 | 新增，已确认 |
| D21 | **不提供官方 Docker 镜像** | 不发布、不测试；server 以系统服务部署 | 新增，已确认 |
| D22 | 其余默认值 | `remote_collect` 默认等待 25 秒、bundle TTL 24 小时、`engines` 为 `>=20.19.0`，见 §22 | 已确认 |

---

## 5. 总体架构

```
浏览器 ── http://127.0.0.1:9730 ──┐
MCP 宿主 ─ http://127.0.0.1:9731 ─┤  或 stdio 桥
CLI（run / ui / …）───────────────┘
                                    │ 仅回环 + Bearer
┌───────────────────────────────────▼────────────────────────────────┐
│ rao-core（每台机器一个实例）                                         │
│  本地 API :9730   MCP :9731   静态 UI                               │
│  ┌──────────┐ ┌─────────────┐ ┌─────────────┐ ┌────────────────┐   │
│  │ NodeLink │ │ goal engine │ │ exec engine │ │ 管理客户端      │   │
│  │ 唯一出站  │ │ initiate    │ │ execute     │ │ admin          │   │
│  │ 心跳/重连 │ │ 台账/预算   │ │ 执行策略    │ │ 经链路管理      │   │
│  └────┬─────┘ └─────────────┘ └─────────────┘ └────────────────┘   │
└───────┼────────────────────────────────────────────────────────────┘
        │ Noise_IK（rao-link/2）
   ┌────▼──────────────────────┐
   │ rao server                 │  可独立部署：系统服务，只监听 :9700
   │ 节点目录 / 路由 / 台账      │
   │ bundle 签发 / 撤销名单      │
   └───────────────────────────┘
```

### 5.1 角色与进程形态

节点角色位有三档，正交授予，没有隐含，都只能由管理员经 bundle 授予：

| 角色位 | 做什么 | 需要对端可达 |
|---|---|---|
| `execute` | 执行 goal，按本机执行策略约束 | 否（拨出） |
| `initiate` | 派发 goal、维护台账、接收事件 | 否（拨出） |
| `admin` | 管理这台 server：节点、bundle、审计 | 否（拨出） |

进程形态只有两种，一台机器上各至多一个：

| 形态 | 命令 | 说明 |
|---|---|---|
| 节点 | `rao core` | 持有一份节点身份，角色位按 bundle 授予的结果；一个角色都没有时只做 UI 与管理客户端 |
| 服务端 | `rao server` | 只加载 server 模块；同机的节点经 `127.0.0.1:9700` 连入 |

v1.1 起 Registry 已经是独立进程（`rao registry`），v2.0 把这件事固定为唯一的
形态，少一种需要测试的组合。`rao registry` 保留为 `rao server` 的别名。

一台机器只有一个节点身份，这直接消除问题 2、3：多个 MCP 客户端共享同一个
core，不再各有各的连接。

### 5.2 端口

| 端口 | 用途 | 绑定 | 冲突时 |
|---|---|---|---|
| 9700 | 节点链路（server） | `0.0.0.0`，可配 | 报错 |
| 9701 | server 的只读状态页 | 仅回环，默认关闭 | 报错 |
| 9730 | 本地 API 与本地 UI | 仅回环（`127.0.0.1` 与 `::1`） | 探测是否为 rao core（§5.3） |
| 9731 | MCP over HTTP | 仅回环（同上） | 同上 |

9730 与 9731 **不漂移**（D15）。初版的「冲突时 +1 探测」有两个问题：MCP 客户端
配置里写死了 `127.0.0.1:9731/mcp`，漂移后即失效；两个 core 同时启动时各自
漂移到不同端口，单实例就不成立了。实际端口写入 `core/runtime.json`，供 CLI
与 UI 发现。端口可以在配置里显式修改（§12.2），但不会自动漂移。

Windows 上 Hyper-V、WSL2 会预留端口段，端口落在其中时绑定报的是 `EACCES` 而
不是 `EADDRINUSE`。core 遇到 `EACCES` 时提示用
`netsh interface ipv4 show excludedportrange protocol=tcp` 查看，并给出改端口的
方法。

### 5.3 单实例

监听端口本身就是互斥量，由操作系统保证、进程死亡自动释放。锁文件只用于发现，
不用于互斥。

1. 读 `core/runtime.json`：`{pid, instanceId, startedAt, version, ports}`。
2. 文件存在则请求 `GET /api/health`，比对 `instanceId`：
   - 一致：已有实例在运行，打印端口后退出 0，调用方复用它；
   - 不一致或请求失败：陈旧记录，继续启动。
3. 依次绑定 `127.0.0.1:9730`、`::1:9730`、`127.0.0.1:9731`、`::1:9731`。
   `::1` 因系统禁用 IPv6 而无法绑定时忽略；被占用则按第 4 步处理。
4. `EADDRINUSE` 时再探一次 health：对方是 rao core 则按第 2 步处理，否则报
   「端口被非 rao 进程占用」并退出。
5. 启动完成后原子写 `runtime.json`（临时文件加 `rename`）。

`instanceId` 每次启动随机生成，所以不需要查进程启动时间来防 pid 复用，也不
依赖 Windows 上已被移除的 `wmic`。

---

## 6. 节点链路协议 v2（`rao-link/2`）

这是 v2.0.0 里节点与 server 之间的唯一传输。所有节点类型共用同一个出站连接
实现 `NodeLink`，取代今天的两份实现（发起端 `RegistryClient`、执行端
`masterLinkLoop`）。一台机器只有一个节点身份、一条链路。

AGENTS.md §4.4 的教训原样继承：`connect` 不带空闲超时、一次性连接守卫、
连接后 `setNoDelay`、内核 keepalive。

消息一览（JSON Lines。首行之后的数据帧一律是
`{"t":"d","n":<计数>,"ct":<base64>}` 的密文信封，与今天相同）：

| 方向 | 消息 | 说明 |
|---|---|---|
| 节点 → server | `register` | 首行：`link`、`nodeId`、`sec`、`e`、`s`、`pl` |
| 节点 → server | `confirm` | 握手后的第一帧，带 `session`（§6.2） |
| 节点 → server | `ping` | 心跳 |
| 发起端 → server | `route-goal` | `target`、`goal`、`routeAckId` |
| 发起端 → server | `route-steer`、`route-cancel` | `target`、`goalId`、载荷、`ack`、`routeAckId` |
| 发起端 → server | `route-status`、`route-attach` | `target`、`goalId`、`routeAckId` |
| 发起端 → server | `list-nodes` | `routeAckId` |
| 执行端 → server | `goal_accepted`、`goal_rejected` | `goalId`；拒绝时带 `code`、`reason` |
| 执行端 → server | `event`、`receipt`、`goal_status`、`goal_snapshot`、`attached` | 按 `goalId` 经台账路由；`attached` 新增 `initiatorId` |
| 管理端 → server | `admin` | `op`、入参、`adminReqId`（§6.5） |
| server → 节点 | `registered`、`error` | 握手回复；失败时带稳定的 `code` |
| server → 节点 | `ready`、`replaced`、`revoked` | 确认成功；被新连接替换；节点被撤销 |
| server → 节点 | `pong`、`route-ack`、`node-list`、`admin-reply` | 应答 |
| server → 执行端 | `goal`、`inject`、`status`、`attach` | goal 信封带 `initiatorId`、`provenance`、`hopBudget` |

### 6.1 注册：首次登记与重连

```
节点                                                    server
│ register {link:2, nodeId, sec:"noise-ik-v2", e, s, pl} ──▶│
│   pl（加密载荷）= {enroll?, roles, caps}                    │ 握手，取出发起方静态公钥
│                                                           │ 已登记：公钥必须一致
│                                                           │ 未登记：校验 enroll token
│◀── {type:"registered", e, pl}                             │
│   pl = {nodeId, roles, serverVersion, session}            │
│ confirm {session} ───────────────────────────────────────▶│ 校验是合法的加密帧
│◀── ready                                                  │ 此刻才上线并替换旧连接
```

- `register` 是 socket 上的第一行，明文部分只有 `nodeId` 与握手字段。
- **token 只在加密载荷里。** 初版把 `enrollToken` 画成 `register` 的明文字段，
  同网段的嗅探者拿到 token 就能抢先登记。Noise IK 第一条消息的载荷用 server
  静态公钥加密，放进 `pl` 即可；今天的 capabilities 就是这样传的。
- `enroll` 只在首次登记时出现。之后的重连只凭密钥持有，不带任何 token。
- 首次登记是「节点静态身份必须与登记公钥一致」这条规则的唯一例外：此刻还
  没有登记公钥，信任来自有效的 bundle token。登记之后，这条连接和之后的每
  一条都必须与登记公钥一致。
- 握手 prologue 由 `rao-node-link|v1|<nodeId>` 改为 `rao-node-link|v2|<nodeId>`，
  仍然绑定 nodeId。
- server 公钥的 pin 不需要单独比对：节点能解开第二条消息，就证明对端持有
  `bundle.pub` 对应的私钥。解不开即 `FINGERPRINT_MISMATCH`。wire 上没有
  「对端静态公钥」这个字段可供比较。
- 失败一律回稳定错误码后断开：`JOIN_BUNDLE_INVALID`、`JOIN_TOKEN_EXPIRED`、
  `JOIN_TOKEN_USED`、`NODE_REVOKED`、`IDENTITY_MISMATCH`、
  `LINK_VERSION_UNSUPPORTED`。

### 6.2 确认后才替换旧连接

server 完成握手后并不立刻相信这个 socket 的持有者：重放的 ik1 帧同样能让握手
走完，而今天的代码此时已经销毁了该 nodeId 的旧连接（问题 15）。

v2 要求新连接先发一帧用会话密钥加密的 `confirm`，server 回 `ready` 之后才：

1. 把节点标记为在线；
2. 向旧连接发 `{type:"replaced"}` 并关闭它；
3. 写审计。

没有 `confirm` 的连接 5 秒后销毁。握手的重放防护集合因此可以带时间窗
（§15.5）。被替换的一侧进入「身份冲突」状态：10 分钟内不再重连，UI 与
`rao doctor` 显示 `CONNECTION_REPLACED`，不再出现两个进程互踢。

P0 把这一条提前到 v1.1.9 时用的是兼容做法：不要求专门的 `confirm`，注册后
的第一帧合法数据帧就算确认（§19）。

### 6.3 心跳与自愈

`NodeLink` 把今天只有执行端才有的保活机制（v1.1.5）搬到所有节点类型上，补上
问题 10：

| 机制 | 取值 | 作用 |
|---|---|---|
| 内核 keepalive | 10 秒 | 发现被中间设备回收的空闲连接 |
| 应用层 ping | 15 秒一次，45 秒无 pong 判死 | 空闲阶段也能发现静默断链 |
| 重连退避 | 0.5 秒起，30 秒封顶，0.5–1.0 倍抖动 | 避免多节点同步重连 |
| 自愈 | 服务托管时默认开启：连续 8 次连接失败后用子进程探测，子进程可达则 `exit(75)` | 进程级网络阻断时交给服务管理器重启 |
| 计数保护 | 发送计数到 2^31 前主动重连 | nonce 只有 32 位（问题 17），回绕即重用 |

server 侧每 30 秒向各连接发一次 ping，90 秒无 pong 判离线，管理页的在线状态
不依赖 TCP 超时。

### 6.4 路由与台账

台账仍是内存中的 `goalId → {initiatorId, targetId, state}`，不持久化。相对
今天有四点变化：

1. **事件只认目标节点。** `ledgerRoute` 只转发 `entry.targetId` 等于发帧节点
   的帧（问题 5）。
2. **goalId 归属校验。** `route-goal` 遇到台账里已有的 goalId：发起方与目标
   都相同则放行，否则拒绝 `GOAL_CONFLICT`（问题 6）。放行的重发不会造成重复
   执行：执行端按 goalId 去重，正在运行的 goal 回 `goal_accepted` 并让这条
   连接订阅它，已结束的 goal 直接回终态，只有未知的 goalId 才启动引擎。
3. **等执行端接单再回执。** server 转发 `goal` 后最多等 3 秒执行端的
   `goal_accepted` 或 `goal_rejected`：被拒则回执直接带拒绝码并删除台账项；
   超时则按今天的语义回 `accepted`（即已入队）。这样执行策略的拒绝（§11.2）
   在 `remote_dispatch` 的返回里就能看到。
4. **台账丢失可重建。** server 重启后台账为空。`route-attach` 增加 `target`
   字段，server 把 attach 转给目标执行端，执行端回 `attached` 时带上 goal
   信封里的 `initiatorId`，与发起方一致才重建台账项。归属信息来自执行端，
   server 不需要为此持久化任何东西。

### 6.5 管理帧

持有 `admin` 角色的节点在链路上发
`{"cmd":"admin","op":…,"adminReqId":…}`，server 回
`{"type":"admin-reply","adminReqId","ok","data"或"error"}`。

| op | 入参 | 说明 |
|---|---|---|
| `overview` | 无 | 版本、指纹、节点数、在线数、运行时长、对外地址 |
| `dashboard` | `n`（可选） | 只读聚合：`overview` + `nodes.list` + `bundles.list` + `goals.list` + `audit.tail`（Web 管理页轮询用） |
| `nodes.list` | 无 | 全部节点：角色、在线、peer、版本、最后活跃、是否撤销、能力、公钥指纹 |
| `nodes.revoke` | `nodeId` | 断链、标记撤销、写拒绝名单 |
| `bundles.create` | `nodeId`、`roles`、`ttlSec` | 返回 bundle 文本，token 只出现这一次 |
| `bundles.list`、`bundles.revoke` | `bundleId` | 未使用的 bundle |
| `goals.list` | 无 | 台账 |
| `audit.tail` | `n` | 最近 n 条审计（从文件尾部按块读取，不加载整个文件） |

角色不符一律 `ROLE_DENIED` 并写审计。变更型操作（`nodes.revoke`、
`bundles.create`、`bundles.revoke`）成功写审计；只读查询（`overview`、
`dashboard`、`nodes.list`、`bundles.list`、`goals.list`、`audit.tail`）成功
不写审计（避免 Web 轮询冲掉真实审计），失败仍写审计（§14.3、§19.7）。

管理操作里只有 `bundles.create` 不幂等，重试会多签一张。它以 `adminReqId`
去重：10 分钟内同一个 `adminReqId` 返回同一个结果。其余管理操作本身幂等，
不做去重。

### 6.6 输入上限与未认证连接

server 对外只开 9700，这一节是它能否放到公网的前提：

| 项 | 取值 | 说明 |
|---|---|---|
| 帧行长度 | 注册前 32 KiB，注册后 1 MiB | 超限回 `FRAME_TOO_LARGE` 并断开。`LIMITS.frameMax`（64 KB）今天只是个常量，没有任何地方强制（问题 13），而且不能直接拿来当上限：`goal_snapshot` 带最近 50 个事件，Noise 帧又是 base64（约 1.37 倍），事件稍大就会超过 64 KB（按事件结构估算，未实测），所以分两档。relay 只解析 join 行，那一条一直有 4096 字节上限，缺的是下面说的检查形态。上限要对「未结束的部分」和「整行」各查一次：只量前者的话，整行与换行符同一段到达时就漏过（P0 第一版读取器就被用例抓到这个洞） |
| 握手前超时 | 10 秒 | 10 秒内没有完成注册的连接销毁（问题 14）。握手之后的确认另有 5 秒（§6.2），只在 `rao-link/2` 有专门 `confirm` 帧之后才能加：v1 的 daemon 注册后 15 秒才发第一帧，按「第一帧即确认」兼容的 P0 不能设确认超时，否则旧节点每轮都会在首帧之前被断开 |
| 连接总数 | 1024，可配 | 超限拒绝新连接并写审计 |
| 单 IP 连接数 | 32，可配 | 多个节点常在同一个 NAT 后面，取宽松值 |

### 6.7 版本偏斜

server 与节点分开部署、分开升级，版本不一致是常态：

- `register` 带链路主版本，`registered` 带 `serverVersion`；目录记录每个节点
  的 rao 版本，管理页标出过旧的节点。
- server 支持当前与上一个次版本的 `rao-link/2`；准备放弃时提前一个次版本在
  管理页与 `rao doctor` 里提示。
- **不兼容 v1 节点。** v2.0.0 的 server 不接受 v1.1.x 的 `noise-ik-v1` 注册，
  一律回 `LINK_VERSION_UNSUPPORTED`，并按 nodeId 写一条审计，管理页据此提示
  「该节点仍是 v1，需要升级」。因此 v1 到 v2 是一次硬切换：server 与全部节点
  在同一个维护窗口内升级（§18），窗口内进行中的 goal 不会保留。

---

## 7. 接入：join bundle

### 7.1 为什么不是「地址 + token」

`Noise_IK` 要求发起方预先知道响应方的静态公钥。这段信息若在链路上明文交换，
中间人可以替换公钥，之后的「加密」实际是在与攻击者通信。join bundle 把信任
锚改为**带外传递**：公钥由管理员从管理页复制，不经过网络到达节点。

### 7.2 格式

```
rao-join://<base64url(JSON)>
```

```json
{
  "v": 2,
  "srv": "rao.example.com:9700",
  "pub": "<server X25519 静态公钥，base64>",
  "fp": "rao-fp:7F3A-91C2-4D08-B6E1",
  "tok": "<一次性 token，32 字节随机>",
  "nid": "macbook-executor",
  "roles": ["execute"],
  "exp": 1797000000
}
```

- `fp` 由 `pub` 推出。放在同一份 bundle 里只是为了人眼核对，校验由握手完成
  （§6.1）。
- `roles` 可以包含 `admin`。
- 不做二维码（D18）：v2.0 只提供文本。

### 7.3 token 语义

| 属性 | 值 |
|---|---|
| 生成 | server 端 `randomBytes(32)`，base64url |
| 存储 | 只存 `sha256(token)`，不落明文 |
| 绑定 | nodeId、roles、过期时间 |
| 次数 | 单次；登记成功后立即标记 `usedAt` |
| 默认 TTL | 24 小时 |
| 撤销 | 管理页删除未使用的 bundle；已接入的节点走「撤销节点」 |
| 传输 | 只出现在 §6.1 的加密载荷里 |

因为 server 只存哈希，bundle 文本只在签发那一刻显示一次；丢了或过期了重新
签发。

### 7.4 节点撤销

`nodes.revoke` 做三件事：

1. 立即销毁该节点当前链路；
2. 在 `nodes.json` 标记 `revoked: true`；
3. 该 nodeId 重连时直接以 `NODE_REVOKED` 拒绝（今天没有拒绝名单）。

撤销后可以重新签发 bundle，让该节点以同一身份重新接入：登记成功即清除
`revoked`。已登记且未撤销的 nodeId 换一把密钥来登记，一律 `IDENTITY_MISMATCH`。

### 7.5 首个管理员

`rao server init` 除了生成 server 密钥，还签发一张 `roles: ["admin"]` 的 bundle
并打印，同样只此一次。管理员在自己的机器上 `rao join` 即可管理这台 server。

管理员机器丢失时，在 server 上执行 `rao server admin-reset <nodeId>` 吊销并
重新签发。机上的管理 CLI（§14.2）始终可用，作为兜底。

---

## 8. 凭据模型

v2.0 **没有任何密码**：登录、cookie、CSRF、口令哈希都不存在。每一项访问都
对应「持有一把密钥或一个 token 文件」。

| 凭据 | 用途 | 存储 | 生命周期 |
|---|---|---|---|
| bundle token | 首次登记身份 | server 只存 `sha256`，不落明文 | 单次，24 小时 |
| 节点身份密钥 | 链路认证 | 节点 `core/credentials.json` | 长期，可撤销 |
| server 静态密钥 | 被节点 pin | server `server-key.json` | 长期；丢失等于全员重新接入（§14.4） |
| 本地 API token | CLI 与本地 UI 访问 9730 | `core/credentials.json` | 长期，`rao token rotate` 轮换 |
| MCP token | MCP 客户端访问 9731 | 同上，独立取值 | 长期，`rao token rotate --mcp` |
| 机上管理 token | server 本机的管理 CLI，只在回环连接上有效 | `local-admin.token` | 长期，`rao server init` 可重新生成 |

- 凭据文件在 POSIX 上是 0600。Windows 上没有这个语义，等价物是「位于用户
  profile 内，或由安装器显式收紧 ACL」（§13.4）。
- 本地 API token 与 MCP token 是两个值：MCP token 只能调 9 个工具，碰不到
  配置、接入、日志接口。
- token 不进 URL 查询串，不进日志。本地 UI 经 URL fragment 传入（§10.2）。
- server 只持有自己的静态密钥和机上管理 token，不持有任何节点的私钥。
- 初版的 Argon2id 一项随密码一起消失。若 v2.1 做公网 Web 登录再选 KDF：Node
  内置的 `crypto.argon2Sync` 从 v24.7.0 才有，而 `engines` 是 `>=20.19`。

---

## 9. 本地 API 与 MCP over HTTP

### 9.1 本地 API（回环 + Bearer）

只供本机 CLI 与本地 UI 使用，永远只绑回环。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 免鉴权：`instanceId`、版本、角色、是否正在 drain |
| GET | `/api/config` | 当前配置，不含任何密钥 |
| PUT | `/api/config` | 改配置：角色、server 地址、执行策略 |
| POST | `/api/join` | 提交 bundle，完成接入 |
| POST | `/api/env/refresh` | 用调用方的环境刷新工具环境快照（§13.5） |
| GET | `/api/node` | 本机身份：nodeId、角色、已 pin 的 server 指纹 |
| GET | `/api/nodes` | server 目录里的节点 |
| POST | `/api/goals` | 派发；必须带 `operationId` |
| GET | `/api/goals` | 列表，可按状态与 `origin` 过滤 |
| GET | `/api/goals/:goalId` | 状态与结果 |
| GET | `/api/goals/:goalId/events?afterSeq=` | SSE，断线按 seq 续传 |
| POST | `/api/goals/:goalId/steer`、`/cancel` | 需 `operationId` |
| GET | `/api/dags/:dagId` | DAG 快照 |
| GET | `/api/reports` | 聚合报告 |
| GET | `/`、`/assets/*` | 本地 UI 静态产物（`dist/web`，免 token；CSP；`/api/*` 仍要 Bearer） |
| GET | `/api/logs?tail=N` | 日志尾，脱敏后 |
| POST | `/api/admin/drain` | 进入 drain 并退出（§15.4） |
| ANY | `/api/remote/<op>` | 转发为管理帧（§6.5），要求本机持有该 server 的 `admin` 角色 |

统一响应信封：

```json
{"ok": true, "data": {}}
{"ok": false, "error": {"code": "...", "message": "...", "retryable": false, "details": {}}}
```

响应经 Redactor 脱敏；唯一例外是 `/api/remote/bundles.create` 的一次性签发响应
（§6.5：bundle 文本只在这一刻交给管理员 UI，日志与其余响应仍脱敏，见 §19.5 与
AGENTS.md §3）。

`operationId` 的幂等语义沿用 AGENTS.md §5：同 key 同参得同回执，同 key 异参被拒。
它的范围是变更型操作，即派发、steer、cancel 与 DAG，经 MCP 工具和本地 API
都一样。配置、接入、drain 本身幂等，不要求 `operationId`；管理操作见 §6.5。

新增错误码（旧码不改名）：

| 码 | retryable | 场景 |
|---|---|---|
| `JOIN_BUNDLE_INVALID` | false | 格式、版本、字段非法 |
| `JOIN_TOKEN_EXPIRED`、`JOIN_TOKEN_USED` | false | token 过期、已使用 |
| `FINGERPRINT_MISMATCH` | false | 第二条握手消息解不开 |
| `NODE_REVOKED` | false | 节点已撤销 |
| `IDENTITY_MISMATCH` | false | 已登记的 nodeId 以另一把密钥登记 |
| `LINK_VERSION_UNSUPPORTED` | false | 链路主版本不被支持 |
| `GOAL_CONFLICT` | false | goalId 已属于其他发起方或目标 |
| `INITIATOR_DENIED` | false | 发起节点不在执行端白名单内 |
| `AGENT_BACKEND_DENIED`、`ENSURE_WORKSPACE_DENIED` | false | 执行策略拒绝这项能力 |
| `WORKSPACE_DENIED`、`WORKSPACE_NOT_FOUND` | false | 路径越界、workspace 不存在 |
| `EXECUTOR_RESTARTED` | false | 执行端重启导致 goal 终止 |
| `CORE_DRAINING` | true | core 正在停止 |
| `LOCAL_TOKEN_INVALID`、`ORIGIN_REJECTED` | false | 本地面鉴权失败 |

### 9.2 MCP over HTTP

| 项 | 约定 |
|---|---|
| 端点 | `POST /mcp`，`StreamableHTTPServerTransport`（已装的 SDK 1.32.2 自带，可直接挂在 `node:http` 上，不需要新依赖） |
| 鉴权 | `Authorization: Bearer <mcp token>` |
| 额外校验 | `Host` 必须是回环形式（`localhost`、`127.0.0.1`、`[::1]`）；`Origin` 必须是本地 UI 自身；启用 SDK 的 DNS rebinding 防护选项 |
| 会话 | `Mcp-Session-Id`；断开不影响 core 中的 goal |
| 工具集 | 现有 9 个，签名不变；`deviceIds` 的值就是 nodeId |

MCP 客户端断开重连后，`remote_status` 与 `remote_collect` 仍能拿到完整结果，
这是「长期在线发起端」的直接体现。

两处行为要跟着传输方式变：

- **`remote_collect` 的默认等待从 120 秒降到 25 秒。** stdio 没有请求级超时，
  HTTP 宿主通常有。到点未完成的 goal 以 `pending` 列出，由调用方再次调用；
  SKILL.md 同步说明这一点（见下方 Skill 分工）。具体数值由 V0-3 校准。
- **stdio 桥只做转发。** `rao mcp --stdio` 把 stdio 原样接到 `127.0.0.1:9731/mcp`
  （初版写的是 9730，那里没有 `/mcp`），桥内不构造 `Orchestrator`。桥的读泵
  死亡时 `exit(3)`，让宿主看到 EOF。

宿主配置由 `rao setup` 写入。ZCode 与 Claude Code 都支持下面的形式（已核对
各自的配置文档）：

```json
{
  "remote-agent-orchestrator": {
    "type": "http",
    "url": "http://127.0.0.1:9731/mcp",
    "headers": { "Authorization": "Bearer <mcp token>" }
  }
}
```

`rao setup` 负责探测：宿主支持 HTTP 就写上面的配置并带上 `timeoutMs`，不支持
则回退 stdio 桥。

**Skill 与 MCP 的分工**：typed schema 与自动工具发现由 MCP 工具
（`src/core/tools.ts`）提供；`src/data/skills/cross-device-orchestrator/SKILL.md`
不重复参数表，只写工作流、plan 质量、幂等/错误处理、DAG/报告、诚实命名与安全
红线。修改工具契约、幂等/等待/错误语义或节点模型时，必须在同一提交更新
SKILL.md 与 `tests/agents.test.ts` 的契约测试（AGENTS.md §9）；`rao setup`
按文件内容差异重新注入 Skill。

### 9.3 多客户端共享的语义

同一台机器上的所有 MCP 客户端共享全部 goal。这是共享，不是隔离：任一客户端
可以 steer 或 cancel 另一个的 goal，并共用全局并发槽（默认 5）。

v2.0 只做一件事：每条 goal 记录发起它的客户端（`origin`，取 MCP 的
`clientInfo.name` 与会话 id），在状态、UI 与 `remote_status` 里可见、可过滤。
不做强制隔离。

---

## 10. Web UI

### 10.1 一份前端，跑在本地

SPA 构建为 `dist/web/`，只由节点 core 在 9730 上托管。页面：

- **本机**：身份、角色、链路状态、版本；
- **节点**：server 目录里的全部节点；
- **Goal**：列表、详情、SSE 事件流；DAG；报告；
- **配置**、**接入**、**日志**；
- **Server 管理**：节点、bundle、台账、审计。

「Server 管理」页调用本机 core 的 `/api/remote/*`，core 经链路转发为管理帧
（§6.5）。管理员不需要能在网络上直接访问 server，server 也不需要开任何 HTTP
端口。本地界面与管理界面因此是同一份前端、同一套鉴权（Bearer），不存在
跨端口 CORS。

### 10.2 鉴权与浏览器侧防护

- `rao ui` 打开 `http://127.0.0.1:9730/#token=<本地 API token>`。fragment 不
  进入 HTTP 请求与日志。SPA 取到后放入 `sessionStorage`，关掉标签页即失效。
- API 响应一律 `Cache-Control: no-store`。
- CSP 为 `default-src 'self'; frame-ancestors 'none'`，构建产物不含内联脚本。
- `Host` 必须是回环形式；带 `Origin` 的请求必须来自本地 UI 自身。

### 10.3 server 上没有 Web 面

v2.0.0 的 server 不托管 SPA，也不提供 HTTP 写接口。机上操作走 CLI（§14.2）。
v1 的只读状态页（`/status`）保留，默认关闭，开启时只绑回环。

### 10.4 前端技术栈

Vite + Preact + TypeScript（D17）。

- **用 Preact 而不是手写 DOM。** 这套界面有近十页由 SSE 驱动的状态，组件化和
  响应式更新值得引入。Preact 的 API 与 React 基本相同，体积小。
- **Vite 负责开发服务器与构建。** `vite`、`preact`、`@preact/preset-vite` 都
  进 devDependencies，构建期依赖不进运行时。`npm run build` 多一步，产出
  `dist/web/`。
- **产物必须满足 §10.2 的 CSP。** 关闭 Vite 的 modulepreload polyfill（它默认
  自动注入），并加一条构建后检查：`index.html` 里不允许出现没有 `src` 的
  `<script>`。这样不依赖对 Vite 内部实现的理解。
- **测试。** 组件用 vitest（仓库已有）加 `@testing-library/preact`；不引入
  浏览器端到端测试框架，端到端靠 §20 的手工清单。
- **Node 版本。** Vite 要求 Node 20.19+ 或 22.12+，高于 v1 的 `engines`
  （`>=20.0.0`）。`engines` 提到 `>=20.19.0`，全仓库只保留一个下限。Node 21
  与 22.0 到 22.11 不能构建前端，在开发文档里注明；发布包带着构建好的
  `dist/web/`，使用者不受这条影响。

### 10.5 v2.1 候选：公网直连 Web 面

只有在「不装 rao 也要用浏览器直接管理」成为真实需求时才做：server 托管同一
份 SPA，密码登录、cookie、CSRF、TLS、登录限速整体一起上线。它不再是远程管理
的前置条件。

---

## 11. Executor 策略

### 11.1 定位

执行策略在 executor 进程里强制，不依赖发起端。它回答的是「谁可以让这台机器
做什么」，而不是「把命令关在某个目录里」。

| 控制 | 防什么 | 不防什么 |
|---|---|---|
| workspace 白名单 | 派错目录、派错机器 | 命令里的 `cd`、`..`、对任意路径的读写 |
| 步骤路径校验 | step 字段把读写引到 workspace 之外 | shell 命令本身的副作用 |
| initiator 白名单 | 不信任的发起节点 | 被信任的节点被劫持 |
| 能力开关 | 误开 `claude` 托管、自动批准、自动 clone | 已开启之后的行为 |

`shell` 步骤是 `/bin/sh -c` 或 `cmd.exe /c` 执行的任意命令。威胁模型见 §3。

### 11.2 接单校验

执行端收到 `goal` 后、启动引擎前依次校验，任一不通过即回 `goal_rejected`，
什么都不执行：

| 顺序 | 校验 | 拒绝码 |
|---|---|---|
| 1 | 发起节点在 `executor.initiators` 内 | `INITIATOR_DENIED` |
| 2 | `goal.agent` 在 `executor.agents` 内；`claudeAutoApprove` 需显式开启 | `AGENT_BACKEND_DENIED` |
| 3 | `ensureWorkspace` 需显式开启 | `ENSURE_WORKSPACE_DENIED` |
| 4 | workspace（缺省用 `default`）存在且在白名单内 | `WORKSPACE_NOT_FOUND`、`WORKSPACE_DENIED` |
| 5 | `ensureWorkspace.path` 在白名单内 | `WORKSPACE_DENIED` |
| 6 | step 的 `cwd`、`artifacts`、`wait_file.path`、`success.fileExists` 位于 workspace 内 | `WORKSPACE_DENIED` |

初版只列了 `goal.workspace` 与 `step.cwd`，第 5、6 步里的其余字段是补上的。
其中 `ensureWorkspace.path` 是任意绝对路径上的 clone 与 checkout 目标。

第 4 步改掉今天的行为：workspace 不存在时执行端静默回退到进程 cwd（守护进程
下通常是 `/`），v2 改为拒绝。

### 11.3 路径规范化

- 展开 `~`，`path.resolve`，存在则 `fs.realpathSync.native`；不存在则对最近的
  存在祖先做 realpath，再拼回剩余的段（`ensureWorkspace` 的目标目录此刻还不
  存在）。
- 包含判断用 `path.relative`：结果为空串，或不以 `..` 开头且不是绝对路径。
  不能用字符串前缀，否则 `/work-evil` 会命中 `/work`。
- Windows：realpath 之后剩余段仍按不区分大小写比较；`/` 与 `\` 等价；junction
  与 8.3 短名由 realpath 归一；UNC 路径同样先规范化再判断。
- macOS：`/tmp`、`/var` 是符号链接，realpath 后落到 `/private`，两侧都规范化
  后再比较。
- 指向外部的符号链接会被 realpath 解析到真实目标，因而被拒。检查与执行之间的
  竞态不处理，这也说明它不是沙箱。

### 11.4 进程树回收

超时与取消时只杀 shell 不够：shell 的子进程会继续运行并占着 stdout、stderr
管道，`close` 事件因此不触发，引擎卡在这一步（问题 16）。Windows 上已在本机
复现并验证修法：

| 做法 | shell | 孙进程 | `close` |
|---|---|---|---|
| `child.kill("SIGKILL")`，v1.1.8 的实现 | 已退出 | 存活 | 4 秒内未触发 |
| `taskkill /PID <pid> /T /F` | 已退出 | 已退出 | 约 0.6 秒后触发 |

- Windows：`taskkill /T /F`。
- POSIX：以 `detached: true` 启动（独立进程组），终止时对 `-pid` 发 `SIGKILL`。
  单条命令会被 shell 直接 exec，今天没问题；管道与 `&&` 组合才会留下孤儿。
  这一条是按 Node 语义推断的，待实测（V0-4）。
- 两种平台都补一条：终止后不等 `close`，以 `exit` 事件加 1 秒宽限为准。
- 适用范围：shell 步骤超时与 cancel、`claude` 后端的超时与取消、core drain。

**P0 实施结果（v1.1.9，详见 §19.2）**：

- 已按上面三条实现。Windows 分支有 4 个用例在 win32 上通过；POSIX 分支在同一组
  用例里于 Ubuntu 20.04 通过，cancel 那条也在 Linux 真机闸门（T4）里生效。
  macOS 没有设备，没跑过。
- cancel 现在会打断正在运行的 shell 步骤。v1.1.8 里 cancel 只在步骤之间生效，
  正在跑的步骤要等它自己结束或超时。实现是 `runShell` 加 `abort()` 钩子，引擎
  一收到 cancel 注入就置位，200 毫秒内整树终止。
- 「`exit` 加 1 秒宽限」顺带解决了另一种卡死：步骤进程正常退出，但留下一个
  后台进程占着 stdout、stderr（`server &`、没重定向输出的 `nohup`）。这种步骤
  原先会卡到超时，超时之后也卡住（shell 已退出，杀不到任何东西，`close` 永远
  不来）。
- **仍未解决**：步骤进程先于超时退出时，Windows 上无法再按树定位孤儿
  （`taskkill /T` 只能从活着的根往下找）。现在只是 goal 不再挂死，孤儿会一直
  活到自己退出。彻底回收需要 Job Object，列入 §11.6。
- 同一场景下，独立运行的 `rda.mjs` 进程要等那个后台进程退出才会自己退出
  （事件循环里留着两个管道句柄；结果事件不受影响，早已发出）。守护进程里只是
  两个句柄，输出不再缓冲。
- **既有缺陷，P0 未修**：Windows 上步骤命令以引号开头会失败——`cmd /d /s /c`
  的 `/S` 吃掉首尾引号，`"C:\Program Files\...\node.exe" …` 被截成
  `C:\Program`。修法是给整条命令再包一层引号（Node 文档的做法）。它改变所有
  Windows 步骤的引号处理，P2 动引擎时一并修并补用例。

### 11.5 配置

| 键 | 默认值 | 说明 |
|---|---|---|
| `executor.workspace.allow` | 空数组 | 空 = executor 角色拒绝启动 |
| `executor.workspace.default` | 空字符串 | goal 未给 workspace 时使用；为空则拒单（`GOAL_INVALID`） |
| `executor.initiators` | `"*"` | `"*"` 或 nodeId 数组；空数组 = 拒绝所有 |
| `executor.agents` | `["builtin"]` | `"claude"` 需显式加入 |
| `executor.claudeAutoApprove` | `false` | |
| `executor.ensureWorkspace` | `false` | |
| `executor.maxConcurrentGoals` | `2` | |
| `executor.env` | `{}` | 覆盖工具环境快照（§13.5） |

完整的节点配置见 §12.2。默认值全部取保守一侧。`rao join` 时若 bundle 带
`execute` 角色，CLI 提示确认白名单与这几项开关，避免「接入即可被任意发起端
执行」。

### 11.6 Roadmap：OS 级隔离

macOS `sandbox-exec`、Linux bwrap 或用户命名空间；Windows 没有低成本的等价
物。接入方式是在 `executor` 下增加 `sandbox: off | seatbelt | bwrap`，§11.2 的
校验逻辑不变。

Windows 的孤儿进程回收也排在这里：把步骤进程放进 Job Object，父进程先退出后
仍能按 Job 整体终止（§11.4）。Node 没有 Job Object 的内置接口，需要原生模块
或包装进程，所以不进 v2.0。

---

## 12. 配置与状态

### 12.1 目录布局

节点（开发机或无头 executor），三平台位置一致，Windows 为 `%USERPROFILE%\.rao`：

```
~/.rao/
  core/
    config.json               0600
    credentials.json         0600  节点私钥/公钥、server pin、本地 API token、MCP token
    env.json                 0600  工具环境快照（PATH 等，不含机密）
    runtime.json                   实例发现：pid / instanceId / 版本 / 端口
  core.log
  state/
    goals/<goalId>.json            发起侧 goal 记录，派发即写
    dags/<dagId>.json
    reports/report-*.json
    ledger.json                    operationId 回执，持久化
    exec/<goalId>.json             执行侧事件缓冲，接单即写
```

独立 server（系统级安装）：

```
/etc/rao/server.json                    配置
/var/lib/rao/
  server-key.json            0600  X25519 静态密钥，身份根，必须备份
  nodes.json                       nodeId → roles / pub / createdAt / lastSeen / revoked / remoteVersion
  bundles.json                     bundleId → nodeId / roles / tokenHash / exp / usedAt
  local-admin.token          0600  机上管理 CLI 用的 token，只在回环连接上有效
  audit.log                        JSON Lines，轮转
```

Windows 上两者分别是 `%ProgramData%\rao\server.json` 与 `%ProgramData%\rao\`。
同机自测直接前台 `rao server`，配置与状态都落 `~/.rao/server/`；系统级安装由
服务定义里的 `--config` 指向 `/etc/rao/server.json`。

### 12.2 节点配置

配置是标准 JSON（RFC 8259），没有注释（D20）。缺省的键等于默认值；rao 创建
配置时写入全部键，方便手改。解析失败时 core 拒绝启动，报出文件名、行、列，
不回退到默认值。

`core/config.json`：

```json
{
  "node": {
    "name": "macbook-executor",
    "roles": ["execute", "initiate"]
  },
  "server": {
    "url": "rao.example.com:9700"
  },
  "executor": {
    "workspace": { "allow": ["~/work"], "default": "~/work" },
    "initiators": "*",
    "agents": ["builtin"],
    "claudeAutoApprove": false,
    "ensureWorkspace": false,
    "maxConcurrentGoals": 2,
    "env": {}
  },
  "core": {
    "localPort": 9730,
    "mcpPort": 9731,
    "autoStart": true,
    "managedBy": "none",
    "drainTimeoutSec": 60
  }
}
```

- `node.name` 在首次 join 时写入。`node.roles` 是自报，服务端权威。
- `executor.*` 的默认值见 §11.5。
- `core.managedBy` 取 `none` 或 `service`，由 `rao service install` 写入。
- `core.localPort` 与 `core.mcpPort` 可以改，但不会自动漂移（§5.2）。

### 12.3 server 配置

```json
{
  "link": {
    "bind": "0.0.0.0:9700",
    "maxConnections": 1024,
    "maxConnectionsPerIp": 32,
    "preAuthTimeoutSec": 10,
    "frameMax": 65536
  },
  "status": { "enable": false, "bind": "127.0.0.1:9701" },
  "bundle": { "ttlSec": 86400 }
}
```

`status` 对应 v1 的只读状态页（§10.3）。默认文件路径见 §12.1。

### 12.4 环境变量

只有 `RAO_STATE_DIR` 仍然覆盖状态目录，测试沙箱依赖它（AGENTS.md §8）。其余
一切走配置文件。

---

## 13. 安装与常驻（三平台）

### 13.1 形态矩阵

| 机器用途 | Linux | macOS | Windows |
|---|---|---|---|
| 独立 server（无用户会话） | systemd 系统服务，专用系统用户 | LaunchDaemon，`UserName` 为专用用户 | 任务计划「启动时」，SYSTEM 或专用本地账户 |
| 开发机节点（initiate、admin） | systemd 用户单元，加 linger | LaunchAgent | 任务计划「登录时」，当前用户交互式 |
| 开发机节点兼 executor | 同上；无头机器用系统单元加 `User=` | 按 §13.3 的判定表 | 同上；无头机器用「启动时」加指定账户 |
| 临时、调试 | 前台 `rao core` | 前台 `rao core`（从 Terminal 启动，在放行范围内） | 前台 `rao core` |

统一入口：`rao service install [--at logon|startup] [--role server] [--account 名称]`、
`rao service uninstall [--role server]`，以及 `rao start | stop | restart | status`
（加 `--role server` 时操作同机的 server 服务）。v1 的 `rao setup` 与
`rao uninstall` 仍然只管 MCP 与 skill 的注入和回滚，两套命令不混用。

### 13.2 Linux

server 用 systemd 系统服务，专用系统用户：

```ini
[Unit]
Description=rao server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/node /usr/lib/node_modules/rao/dist/server.js --config /etc/rao/server.json --home /var/lib/rao
User=rao
Group=rao
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6
ReadWritePaths=/var/lib/rao

[Install]
WantedBy=multi-user.target
```

- `rao service install --role server` 创建系统用户 `rao`、写 `/etc/rao/server.json`、
  安装单元。
- `ExecStart` 必须是 node 的绝对路径，且对服务用户可读。node 装在某个用户的
  home 下（nvm）时，安装器给出警告。
- 开发机节点用 systemd 用户单元：`systemctl --user enable --now rao-core`，
  需要「未登录也运行」时执行 `loginctl enable-linger`。
- §6.3 自愈用的退出码 75 由 `Restart=on-failure` 接住。

### 13.3 macOS

约束来自 §1.3：进程只要往同网段直连地址拨号，就得在 TN3179 的放行范围内。
TN3179 原文列了三类：launchd 启动的 daemon、root 进程、从 Terminal 或 SSH 运行
的命令行工具及其子进程，并明确豁免不适用于 launchd agent。原文没有要求
daemon 必须以 root 运行，所以 `UserName` 形态有文档依据。

LaunchDaemon 的代价不在本地网络隐私，而在它不属于用户的登录会话：

| 影响 | 后果 | 对策 |
|---|---|---|
| PATH 是系统最小集 | shell 步骤与工具探测找不到 Homebrew、nvm、pyenv 装的工具 | 工具环境快照（§13.5） |
| 受保护目录 | Desktop、Documents、Downloads 下的 workspace 可能被拒访问 | 实测；`rao doctor` 在白名单含这些目录时警告 |
| 用户级系统设置不继承 | 不影响节点链路，它是裸 TCP | 无 |

这两条是按 macOS 的一般行为写的，没有在测试机上验证。所以安装形态由 V0-1
的实测结果决定：

| 实测结果 | 默认形态 |
|---|---|
| LaunchDaemon（`UserName`）过本地网络隐私检查，工具与目录都正常 | LaunchDaemon |
| 过检查，但受保护目录被拒 | LaunchDaemon；白名单含受保护目录时建议改用下一行 |
| 过不了检查 | LaunchAgent；server 同网段时提示配置系统放行名单（§1.3，已实测有效） |

server 角色不受这个问题影响：它不执行 shell 步骤，而且本地网络隐私只限制
出站，入站监听不受限。

LaunchDaemon 的安装物：

| 键 | 值 |
|---|---|
| `Label` | `com.rao.core` |
| `ProgramArguments` | node 绝对路径、`dist/cli.js` 绝对路径、`core`、`--home /Users/<user>/.rao` |
| `WorkingDirectory` | `/Users/<user>/.rao` |
| `UserName` | 运行用户，不是 root |
| `RunAtLoad` | `true` |
| `KeepAlive` | `{SuccessfulExit: false}` |
| `StandardOutPath`、`StandardErrorPath` | `~/.rao/core.log` |

这个实验不需要 v2 代码：用现有的 `rda_daemon.mjs serve` 写一个同样的 plist
即可，步骤与通过标准见 V0-1。

### 13.4 Windows

安装器生成任务计划 XML，用系统自带的 `schtasks /Create /TN <名> /XML <文件> /F`
注册，不引入第三方服务包装器。

不用 Windows 服务的原因：`node.exe` 不是服务程序，用 `sc.exe create` 注册会在
启动超时后报 1053；要做真正的服务需要 NSSM、WinSW 这类包装器。任务计划是
系统自带的，v2.0 用它；真服务包装留作可选项。

任务定义必须显式覆盖的默认值（任务计划的默认值会杀死常驻进程，具体以 V0-2
导出的 XML 为准）：

| 设置 | 任务计划默认 | rao 取值 | 原因 |
|---|---|---|---|
| `ExecutionTimeLimit` | PT72H | PT0S | 默认 3 天后被终止 |
| `DisallowStartIfOnBatteries`、`StopIfGoingOnBatteries` | true | false | 笔记本拔掉电源即停 |
| `RestartOnFailure` | 无 | 1 分钟间隔，最多 3 次 | 崩溃后拉起 |
| `StartWhenAvailable` | false | true | 错过的触发补跑 |
| `MultipleInstancesPolicy` | IgnoreNew | 显式写出 | 不依赖默认值 |

触发器与登录类型：

| 用途 | 触发器 | 登录类型 | 所需权限 |
|---|---|---|---|
| 开发机节点 | 登录时，指定用户 | InteractiveToken（用户会话内，不保存密码） | 普通用户（待实测，V0-2） |
| 无头 executor、独立 server | 启动时 | SYSTEM，或指定本地账户（S4U，不保存密码） | 管理员 |

窗口：交互式登录的任务里直接启动 `node.exe` 会弹出控制台窗口。动作改为
`conhost.exe --headless node.exe …`（待实测，V0-2）；不可用时退回指定账户的
非交互登录类型。

路径与权限：

- 节点状态目录是 `%USERPROFILE%\.rao`，与 v1 相同，迁移不用搬文件，继承
  用户 profile 的 ACL。
- 独立 server 的状态目录是 `%ProgramData%\rao`。`ProgramData` 默认允许本机
  所有用户读取，安装器必须收紧 ACL，只留运行账户、SYSTEM、Administrators；
  `rao doctor` 用 `icacls` 复核。
- Windows 上 `chmod` 没有意义（v1 已经跳过），上面两条就是「0600」的等价物。

进程：

- 自动拉起 core 用 `detached: true` 加 `windowsHide: true`。v1 的 `cmdStart`
  没有后者，会留一个控制台窗口。
- Windows 上没有 POSIX 信号：End Task 与 `taskkill` 都是直接终止，`SIGTERM`
  处理器不会运行。所以停止一律走 `rao stop` 的 drain 接口；崩溃恢复（§15）
  必须在「随时可能被硬杀」的前提下成立。
- 终止步骤用 `taskkill /T /F`（§11.4）。
- 防火墙：server 角色安装时添加入站规则，仅限 node.exe、仅限 TCP 9700：
  `netsh advfirewall firewall add rule name="rao server 9700" dir=in action=allow protocol=TCP localport=9700 program="<node.exe>"`。
- 保留端口：见 §5.2 的 `EACCES` 处理。
- 系统代理：回环请求是否绕过代理取决于代理软件的绕过名单。本地面同时监听
  `127.0.0.1` 与 `::1`，Host 校验接受三种回环写法；`rao doctor` 在检测到系统
  代理且绕过名单不含回环地址时给出提示。
- 原子写：`rename` 在 Windows 上可能因杀毒软件或索引器短暂占用而失败，统一
  带 `maxRetries` 与 `retryDelay`，与 AGENTS.md §8 的 ENOTEMPTY 教训同理。

### 13.5 工具环境快照

服务管理器启动的进程拿不到用户 profile 里设置的 PATH，macOS launchd 与 Linux
systemd 都是这样。executor 的 shell 步骤和 `which()` 都继承 core 的环境，于是
出现「终端里能跑，装成服务就找不到命令」。

- `rao service install`、`rao join`、`rao env refresh` 运行在用户的 shell 里，
  把当时的 `PATH`（Windows 另加 `PATHEXT`）写入 `core/env.json`。只记这些，
  不记整个环境。
- 快照存在时，core 一律用它构造 executor 子进程的环境，与 core 自己是怎么
  启动的（前台、自动拉起、服务）无关。`executor.env` 可以覆盖。
- `rao doctor` 比较当前 shell 的 PATH 与快照，不一致时提示 `rao env refresh`。

### 13.6 自动拉起的边界

- `rao mcp --stdio`、`rao run`、`rao ui` 找不到 core 时自动拉起一个：继承
  `RAO_STATE_DIR`，最多等 10 秒。
- 已经 `rao service install` 过的机器（`managedBy: service`）不自动拉起，改为
  提示 `rao start`，避免与服务管理器争同一个节点身份。
- 自动拉起的 core 继承启动者的环境。macOS 上由 GUI 宿主拉起的进程不在本地
  网络隐私的放行范围内，这种场景只适用于 server 不在同网段；macOS 上的
  executor 节点必须 `rao service install`。

### 13.7 `rao doctor` 的检查项

| 平台 | 检查 |
|---|---|
| 通用 | core 是否在运行、版本握手是否一致、链路状态、凭据文件权限、端口是否被占用、v1 状态是否已迁移 |
| Linux | 用户单元是否存在、linger 是否开启、工具环境快照是否过期 |
| macOS | 本地网络隐私的特征（同网段 `EHOSTUNREACH` 而回环与路由可达）、是否以 LaunchAgent 运行且 server 同网段、白名单是否含受保护目录、工具环境快照是否过期 |
| Windows | 凭据目录 ACL（`icacls`）、保留端口段、系统代理是否绕过回环、任务计划的设置是否被改动、工具环境快照是否过期 |

---

## 14. 独立 server 部署

### 14.1 形态

`rao server` 是前台进程，只加载 server 角色的模块；`rao-server` 是等价的入口，
供服务管理器直接启动。

| | Linux | Windows | macOS |
|---|---|---|---|
| 配置 | `/etc/rao/server.json` | `%ProgramData%\rao\server.json` | `/etc/rao/server.json` |
| 状态 | `/var/lib/rao` | `%ProgramData%\rao` | `/var/lib/rao` |
| 运行身份 | 系统用户 `rao` | SYSTEM 或专用本地账户 | `UserName` 指定的专用用户 |
| 常驻 | systemd | 任务计划「启动时」 | LaunchDaemon |
| 入站放行 | ufw、firewalld 或云安全组放行 TCP 9700 | 安装器添加入站规则 | 同 Linux |

对外只有 9700。它是裸 TCP 上的 Noise 链路，L7 反向代理与 CDN 用不上，L4 透传
可以。

### 14.2 初始化与机上管理

```bash
sudo rao server init                 # 交互：生成密钥，打印指纹与首张 admin bundle
rao server init --non-interactive --admin-node admin-laptop --public-host rao.example.com:9700
```

非交互模式只输出一个 JSON 对象，供脚本读取。`init` 做三件事：生成
`server-key.json`；生成机上管理 token `local-admin.token`；签发首张 admin
bundle（§7.5）。

`init` 可以重复运行：已有的密钥和 token 保持不变，只补缺失的项；admin
bundle 只在还没有任何 admin 节点时签发。

机上管理 CLI 经回环连到 9700，首行发
`{"cmd":"local-admin","token":"<local-admin.token>"}`。server 只在连接来自
回环且 token 一致时接受，此后这条连接拥有管理权限，走同一套管理帧。

这里刻意不登记一个「本机的 admin 节点」：那会让 server 持有一份节点私钥，
违反 AGENTS.md §6，而且这份私钥进了备份就可以远程管理。token 只能在本机的
回环连接上使用，丢了由 `init` 重新生成。token 与它签发的 bundle 文本只在
本机回环上明文传输。

不存在第二个管理入口：

```
rao server status | nodes | bundle --node <id> --roles execute | revoke <id> | admin-reset <id> | audit
```

### 14.3 审计与监控

- 审计事件：server 启动与版本、节点登记、撤销、身份冲突、bundle 签发与撤销、
  每一次管理操作、被拒绝的路由请求（角色不足、goalId 冲突）、超过连接上限、
  被拒绝的 v1 节点注册（§6.7）。
- `audit.log` 是 JSON Lines，10 MB 轮转，保留 5 份。不含 token、密钥、goal 正文。
- 监控：`rao server status` 输出 JSON；只读状态页可按需开启（仅回环）。进程
  存活交给服务管理器。
- 时间：bundle 的 TTL 与审计时间戳依赖系统时钟，服务器需要启用 NTP。

### 14.4 备份、升级与密钥

| 项 | 做法 |
|---|---|
| 必须备份 | `server-key.json`、`nodes.json`、`bundles.json`。`local-admin.token` 不必备份，丢失后由 `rao server init` 重新生成 |
| `server-key.json` 丢失 | 所有节点的 pin 失效，必须重新签发 bundle，全部重新接入 |
| 轮换 server 密钥 | v2.0 只支持「换钥后全员重新接入」；经现有链路的带内轮换排 v2.1 |
| v1 → v2 | 硬切换，见 §18 的升级顺序 |
| server 升级 | `npm i -g rao@2.x`，然后 `rao restart --role server`（先 drain）；节点按 §6.7 陆续升级 |
| 节点升级 | `npm i -g rao@2.x`，然后 `rao restart` |

不提供官方 Docker 镜像（D21）。server 是一个普通的 Node 进程，按 §14.1 以
系统服务部署。自己把它打包进容器属于个人部署方式，不在支持与测试范围内。

---

## 15. 生命周期：重启、恢复、升级

v1 里这些问题靠进程退出兜底，core 与 server 常驻之后都要显式处理。

### 15.1 派发即落盘与发起端恢复

- goal 记录在派发时写入 `state/goals/<goalId>.json`，每次状态变化更新：最多
  延迟 1 秒，终态立即写（问题 11）。事件流仍在终态时整体落盘，进行中的事件
  靠重连重放。
- core 启动时读出全部非终态 goal，逐个走今天的 attach 路径：`route-attach` →
  执行端按 seq 重放缓冲事件 → `pumpDaemon` 按 seq 去重后继续。seq 去重与
  attach 设施都是现成的。
- 恢复预算 10 分钟，独立于链路抖动用的 `resumeAttempts`。超时则终态 `failed`。
- DAG 不跨重启：未完成的 DAG 标记 `interrupted`，已派发的节点按单 goal 恢复，
  未派发的节点标记 skipped。

目标 1 的准确表述因此是「不依赖 MCP 客户端进程，core 重启后可恢复」。

### 15.2 执行端重启

执行端接单时即写 `state/exec/<goalId>.json`（今天只在结束时写）。启动时扫描
到 `running` 的记录，合成为一条 `failed` 结果，原因 `EXECUTOR_RESTARTED`。发起
端恢复时经 attach 取到这条结果，不必等 90 秒的事件静默看门狗。

### 15.3 server 重启

节点按退避重连；台账按 §6.4 重建；进行中的 goal 在执行端继续运行。

### 15.4 停止、drain 与升级

- `rao stop` 与 `rao restart` 走本地 API 的 drain：标记 `draining`（派发返回
  `CORE_DRAINING`，可重试），等待运行中的 goal 结束，默认最多 60 秒，超时后
  取消并回收进程树，然后退出。执行端同理。
- 被硬杀（崩溃、Windows 的 End Task、`kill -9`）没有 drain，靠 §15.1 与 §15.2
  恢复。
- 版本握手：`runtime.json` 与 `/api/health` 带版本和 `instanceId`。CLI 的主版本
  与 core 不同、或 CLI 比 core 新时，写操作拒绝执行并提示 `rao restart`，读
  操作只告警。stdio 桥启动时做同样的检查。
- v1.1.7 的教训（派发时无条件重启 daemon，杀掉了在跑的 goal）在这里的对应物
  是：升级永远由用户显式触发，并且带 drain。

### 15.5 状态清理

| 对象 | 上限 | 过期后 |
|---|---|---|
| `Orchestrator.runs`、`dags`（内存） | 终态条目 500 条或 1 小时 | 淘汰；磁盘记录仍在，`remote_status` 回退读取 |
| `OperationLedger` | 1 万条、24 小时 | 持久化到 `state/ledger.json`；过期后回执为 unknown |
| server 的握手重放集合 | 5 万条、10 分钟 | 淘汰；安全性由 §6.2 的确认保证 |
| `state/exec/`、`state/goals/`（磁盘） | 每类 30 天或 2000 个文件 | 启动时清理终态记录 |
| `audit.log` | 10 MB × 5 份 | 轮转 |

回执持久化后，AGENTS.md §5 的语义要改一句：「回执随 core 重启保留，TTL 过期
后丢失；unknown 回执仍然不构成未执行的证明」。

---

## 16. 移除清单与代码去向

| 对象 | 位置 | 处置 | 原因 |
|---|---|---|---|
| `ssh.ts`、`sshDaemon.ts`、`ssh2util.ts`、`tcpDaemon.ts`、`daemonChannel.ts`、`channel.ts`、`lineStream.ts`、`probe.ts` | `src/transports/` | 删除 | D8；relay 不依赖它们 |
| `provision`、`remoteHashes`、`RDA_FILES`、`computeCodeHash` | `src/provision.ts`、`src/runtime/rda_daemon.mjs` | 删除 | 不再向远端部署运行时 |
| `rda_daemon.mjs` | `src/runtime/` | 删除 | 本地 TCP daemon、stdio 桥、配对、启停都随 SSH 消失；链路循环由 `NodeLink` 取代 |
| `pair-create`、`pair`、`createPairingCode`、`rao pair` | `src/registry/server.ts`、`src/cli.ts` | 删除 | D9 |
| `devices.json` 读写、`passwordOf`、keyring | `src/devices.ts`、`src/cli.ts` | 删除；`DeviceRegistry` 改为纯内存的节点目录 | D8 |
| `pumpSpawn`、`Transport.provision`、`MultiTransport` | `src/orchestrator.ts` | 删除 | 只剩一种传输 |
| `devices add`、`devices remove`、`doctor` 的 SSH 检查 | `src/cli.ts` | 删除 | 同上 |
| `scripts/device-verify.mjs` | `scripts/` | 删除；`registry-verify.mjs` 改写为 `cluster-verify.mjs` | 闸门改走节点链路 |
| `ssh2`、`keyring`、`@types/ssh2` | `package.json` | 删除 | 随 SSH 与密码认证消失 |
| `rda.mjs`、`protocol.mjs`、`noise.mjs` | `src/runtime/` | **保留**，由 core 直接 import | D14 |
| `src/relay/server.ts` | `src/relay/` | **保留** | D16 |
| `protocol.ts` 与 `protocol.mjs` 的重复定义 | `src/` | v2.0 不动，v2.1 随合并消除 | D14 |

`GoalEngine` 在 v2.0 只改两处：workspace 不存在时拒绝而不是回退（§11.2）；
终止步骤时回收进程树（§11.4）。`tests/runtime_rda.test.ts` 的既有用例不改，
只为这两处补用例；引擎里沉淀的字段教训（AGENTS.md §4.3、§4.5、§4.7）不受
影响。

---

## 17. 工程不变量修订

### 17.1 AGENTS.md

修订随 P2 同批合入。P0 作为 v1.1.9 发布时不动 AGENTS.md，所以 P0 的每一项
都必须在现行不变量下成立，见 §19 末尾对第 7 项的处理。

下表是与 AGENTS.md 逐条对照的结果。「性质」一栏区分两种情况：「有意推翻」
是设计决定要换掉这条不变量，「初版遗漏」是设计已经与它冲突、但初版方案没有
列出来。未列出的条文不受影响：§1 版本唯一来源，§4.1、§4.2、§4.5、§4.7，§7
盲转发，§8 的其余三条。

| 条文 | 现状 | 修订后 | 性质 |
|---|---|---|---|
| §1 发布流程 | 真机 T1–T6 通过才打 tag | 三平台 CI 矩阵全绿，加 `cluster-verify.mjs`，加 §20 的手工清单 | 有意推翻 |
| §2 运行时 | `src/runtime/*.mjs` 是零依赖部署物；`RDA_FILES` 与 `computeCodeHash` 一致 | 取消部署物定位，两处清单随之删除；三个 `.mjs` 由 core import，仍须零依赖，Node 版本随 `engines`；`tsconfig` 排除与 `copy-runtime.mjs` 保留 | 有意推翻 |
| §2 wire 协议 | `PROTOCOL_VERSION = "rao/1"` 的破坏性变更必须升主版本 | 规则不变，适用范围写清楚：goal 与事件协议仍是 `rao/1`，节点链路单独编号为 `rao-link/2`，两个版本常量同在 `src/protocol.ts`；任一发生破坏性变更都升主版本 | 初版遗漏 |
| §3 凭据 | 认证只走密码；`devices.json` 含明文密码，永远不许提交 | 无密码模型：只持有密钥与 token，token 只存哈希，「无环境变量凭据」不变；凭据文件 POSIX 0600，Windows 为 profile ACL 或显式收紧；日志脱敏；任何含密钥或 token 的文件不得进仓库，`.gitignore` 随 `devices.json` 的移除同步更新 | 有意推翻；后半句初版遗漏 |
| §4.3 | spawn 模式 stdin=DEVNULL | 规则不变，改写为「所有子进程（shell 步骤、`claude` 后端）stdin=DEVNULL」；「spawn 模式」这个说法随 SSH 传输消失 | 措辞过时 |
| §4.4 | daemon 桥与 master 链路禁止空闲超时 | `NodeLink` 禁止空闲超时，适用于全部节点类型；心跳判死（45 秒无 pong）是应用层的活性检测，不属于被禁止的空闲超时 | 有意推翻 |
| §4.6 | client-bridge 读泵死亡要 `exit(3)` | stdio 桥的读泵死亡要 `exit(3)` | 有意推翻 |
| §5 幂等 | 四个 MCP 工具要求 `operationId`；回执随进程重置丢失 | 范围扩到本地 API 的同类操作（§9.1），管理操作见 §6.5；回执持久化并带 TTL；重启恢复只做 attach，绝不重发 goal；v1 的错误码不删不改 | 初版遗漏 |
| §6 命名 | 服务端 Registry（`rao registry`）；两档角色位；`initiate` 必须来自配对；不持有密码与私钥 | 服务端角色 `server`（`rao server`，`rao registry` 为别名）；三档角色位 `execute`、`initiate`、`admin`，只能由管理员经 bundle 授予；职责增加 bundle 签发与撤销、拒绝名单、审计、管理帧；仍然不持有任何节点的私钥与任何密码 | 有意推翻；最后一句初版遗漏 |
| §7 Noise_IK | initiator 静态身份必须与登记公钥一致；重放即断链 | 「与登记公钥一致」只对首次登记例外，例外处的信任来自 bundle token；握手重放：已知的 ephemeral 直接拒绝，未识别的重放因无法确认而不能上线，5 秒后断开；其余不变 | 初版遗漏 |
| §7 配对 | 6 位码、5 分钟、nodeId 绑定；密钥丢失后必须重新配对 | 改为 bundle、公钥 pin、拒绝名单；「密钥丢失或节点被撤销后只能凭新 bundle 重新登记」这一点不变 | 有意推翻 |
| §8 测试 | L6 真机 SSH 闸门 | 见 §17.2 | 有意推翻 |

新增的不变量：

- 步骤终止必须回收整棵进程树（Windows `taskkill /T /F`，POSIX 进程组）。
- 新连接未经确认不得替换旧连接；数据帧发送计数到 2^31 前必须重连。
- server 对外只监听 9700；本地面只能绑回环。
- 9730 与 9731 不得漂移。
- workspace 白名单不得在文档、UI、skill 中称为沙箱或隔离。
- `rename` 与 `rm` 在 Windows 上统一带 `maxRetries`、`retryDelay`。
- （P0 得出）要让对端读到的最后一帧不得 `write()` 后立刻 `destroy()`：先
  `pause()`，`write()`，`end()`，再用兜底定时器 `destroy()`。
- （P0 得出）按行读取的长度上限对「未结束的部分」和「已结束的整行」各查一次。
- （P0 得出）管理类命令只接受回环来源加管理令牌；注册令牌不是管理凭据。

### 17.2 TEST-POLICY

- L6 拆成两层：`cluster-verify.mjs`（本机多进程加真实网卡，进发布闸门）与
  三平台手工清单（§20）。
- 新增平台矩阵规则：Windows 专属与 POSIX 专属的用例在对方平台上 skip 并注明
  原因；CI 在三个平台上各跑一遍全量用例。
- 新增必测语义：确认后替换、台账重建、bundle 的全部拒绝路径、执行策略六步、
  重启恢复、状态清理、进程树回收。
- L3、L4 里随 SSH 与 daemon 消失的用例删除，改为 core 进程级用例。
- **新增规则：测试不得触发 core 的自动拉起。** 需要 core 的用例显式启动，
  结束时 drain 停止，并在 `afterAll` 断言没有残留进程。自动拉起的 core 会在
  用例结束后继续运行，占用 9730、9731，并占着日志句柄，这正是 Windows 上
  ENOTEMPTY 的来源。

---

## 18. 迁移（v1.1.8 → v2.0.0）

`rao migrate` 幂等，升级后可以多次运行。

| 旧 | 新 | 说明 |
|---|---|---|
| `~/.rao/node-key.json` | `core/credentials.json` | 复用私钥、公钥、角色、nodeId；server pin 的字段名由 `masterPub` 改为 `serverPub`；丢弃 `enrollmentToken`；server 地址改写入 `config.json` |
| `~/.rao/registry-noise.json` | `server/server-key.json` | **初版遗漏。** server 静态私钥，不迁则所有节点的 pin 失效 |
| `~/.rao/nodes-noise.json` | `server/nodes.json` | 补 `revoked: false`、`createdAt`；已登记的角色原样保留 |
| `~/.rao/master-token` | 丢弃 | 管理入口改为 `rao server init` 签发的首张 admin bundle（§7.5） |
| `~/.rao/nodes.json` | 丢弃 | 目录改为链路实时查询 |
| `config/devices.json` | 丢弃 | 打印被丢弃的 SSH 设备清单，以及每台设备「安装 rao、用 bundle 接入」的后续步骤 |
| `~/.rao/goals/` | `state/exec/` | 执行端事件缓冲，只搬终态 |
| `<项目>/runs/` | 不自动迁移 | 记录是 cwd 相对的，`migrate` 找不到；提供 `--runs <dir>` 手动导入终态记录 |
| `~/.rao/daemon.json`、`daemon.log` | 丢弃 | daemon 不复存在 |

**已配对节点不需要重新接入。** 初版建议全部重走一次；实际上迁移保留了 server
密钥与节点公钥登记，重连只凭密钥持有（§6.1），节点侧只需要把 v1.1.x 换成
v2.0.0。只有撤销后重新登记的节点才需要新 bundle。

**升级顺序是一次硬切换。** v2 的 server 不接受 v1 节点，v2 的节点也连不上 v1
的 server（§6.7），所以没有「先升一半」的中间状态：

1. 等台账上的 goal 全部结束；
2. 升级 server，运行 `rao migrate` 与 `rao server init`；
3. 逐台把节点升级到 v2.0.0，运行 `rao migrate`；
4. 在管理页确认全部节点重新上线；仍离线的节点看审计里有没有被拒的 v1 注册。

窗口内进行中的 goal 不会保留。

代价最大的是原来的 SSH 设备：每台都要装 Node ≥ 20.19 与 `rao` 包（离线环境用
`npm pack` 产出的 tarball），再经 bundle 接入。v1.1.x 只要求 Node ≥ 18 和四个
文件，这一点要写进升级说明。

`rao migrate` 结束时提示删除 `config/devices.json`：它含明文密码，迁移后已经
没有用途。

三平台的 `~/.rao` 位置一致（Windows 为 `%USERPROFILE%\.rao`），迁移步骤相同。

版本：**v2.0.0**。

---

## 19. 分阶段与验收

工作量是粗估，按单人计。不确定性最大的是前端与三平台安装器。

| 阶段 | 内容 | 退出条件 | 估算 |
|---|---|---|---|
| **V0 验证** | §19.1 的五项实验，不产生产品代码 | 每项得出「通过或不通过」以及对应的形态选择 | 2–3 天 |
| **P0 补丁** | 不改架构的安全与健壮性修复，可作为 v1.1.9 发布 | 下列各项都有自动化用例 | 4–6 天 |
| **P1 core 化** | 单实例、本地 API、MCP HTTP 与 stdio 桥、统一链路与心跳、状态清理、派发即落盘与恢复、drain 与版本握手、工具环境快照、`rao run` 走 core、三平台 CI 矩阵 | 三平台前台 `rao core` 行为一致；两个 MCP 客户端并发，一方断开后另一方仍能取结果；core 重启后进行中的 goal 恢复 | 10–15 天 |
| **P2 接入与协议** | 链路 v2、bundle、管理帧与机上 CLI、执行策略、executor 进 core、输入上限、删 SSH 与配对、`rao migrate` | 全新节点从零接入；原 SSH 用例改写完成；全量用例在三个平台上全绿 | 12–18 天 |
| **P3 管理与安装器** | 本地 UI、Server 管理页、三平台安装器、`rao doctor` 的平台检查、`engines` 提到 `>=20.19.0`、部署文档 | 浏览器完成节点接入与撤销的全流程；三平台关闭终端后会话后持续在线（§20 手工清单） | 12–18 天 |

P0 的内容，括号内是 §1 的问题编号：

1. `ledgerRoute` 校验目标节点（5）。
2. `route-goal` 的 goalId 归属校验（6）。
3. 管理凭据拆分，`pair-create` 只接受回环来源（4、9）。
4. 节点撤销与拒绝名单。
5. 帧行长度上限在三处监听上强制执行（13）。
6. 握手前超时与连接数上限（14）。
7. 新连接确认后才替换旧连接（15）。它要在次版本里发布，所以必须向后兼容：
   把注册成功后的第一帧合法数据帧视为确认，不要求专门的 `confirm`（Noise
   连接上就是合法加密帧）。v1 的 daemon 每 15 秒 ping 一次，旧节点不用升级
   就能通过；重放的 ik1 产生不了合法加密帧，照样被挡住。
8. 步骤终止回收进程树（16）。
9. initiator 链路心跳（10）。

第 3 项只影响 `rao pair` 这条管理路径，节点侧不受影响；其余各项都不改 wire
的格式。所以 P0 整体不触发 AGENTS.md §2 的「破坏性变更升主版本」。§1.1 的
问题 1、2、3、7、8 与 §1.2 的问题 11、12 属于架构问题，分别在 P1 与 P2
解决。

### 19.1 V0 验证

| 编号 | 验证什么 | 怎么做 | 通过标准 |
|---|---|---|---|
| V0-1 | macOS LaunchDaemon（`UserName`） | 用现有 `rda_daemon.mjs serve` 写一个 plist 并安装；关闭全部 SSH 会话 | 10 分钟内链路零断开；记录 PATH、`claude`、`git`、`node` 的解析结果、`~/Documents` 下的 workspace 是否可读写 |
| V0-2 | Windows 任务计划 | 注册一个临时任务跑 `rao core`，或等价的长驻脚本 | 无控制台窗口；进程崩溃后按策略重启，正常退出与手动 End Task 后不重启；`ExecutionTimeLimit` 与电池设置生效；确认普通用户能否创建登录时任务 |
| V0-3 | MCP 宿主的回环 HTTP | ZCode 与 Claude Code 各连一次 `http://127.0.0.1:9731/mcp` | 两个宿主都接受非 TLS 的回环地址；测出默认请求超时，校准 §9.2 的 25 秒 |
| V0-4 | POSIX 进程树 | Linux 与 macOS 上跑带管道的步骤并令其超时 | 进程组方案下无孤儿进程，`close` 正常触发。**Linux 已通过**（2026-12-13，`tests/runtime_rda.test.ts` 全量 + 真机 T4）；macOS 待做 |
| V0-5 | Windows 无头账户 | 以「启动时加指定账户」运行 core | `%USERPROFILE%` 与状态目录可访问 |

V0-1 的结果决定 §13.3 的默认形态，V0-2 决定 §13.4 的窗口处理方式。
V0-4 的 Linux 部分已了结：P0 带上了进程组的实现和用例，在 Ubuntu 20.04 上
`tests/runtime_rda.test.ts` 18 个用例全过，真机闸门 T4（cancel）也走的就是这条
路径。macOS 部分仍欠着，有机器时跑同一个文件即可。

### 19.2 P0 实施记录（2026-12-13）

P0 作为 v1.1.9 提交在分支 `feature/v1.1.9-p0-hardening`（`9565622` 实现、
`b4f3956` 跟进修复、随后发版提交）。209 个用例在 Windows 与 Linux 上全绿，类型
检查与构建通过。真机闸门（Linux 设备 `diablo-100`）：`device-verify.mjs`
T1–T4、T6 通过（T5 需要 `claude`，设备上没有）；`registry-verify.mjs` 通过，
静置 30 秒后连派两个 goal 成功、链路零断开。**macOS 上什么都没跑过。**

| 项 | 结果 | 与计划的出入 |
|---|---|---|
| 1 台账路由 | 只有该 goal 的执行端能往回发帧；有用例 | |
| 2 goalId 归属 | `GOAL_CONFLICT` 入错误码表；有用例 | 同一组「发起方 → 目标」可以重发，换人或换目标才拒绝 |
| 3 管理凭据拆分 | 新增 `~/.rao/admin-token`；`pair-create` 只接受回环来源加管理令牌 | `rao pair` 的 `--registry` 不是回环地址时直接报错退出（原先忽略主机名，一律连 127.0.0.1） |
| 4 撤销 | `node-revoke` / `node-restore` 一次性命令，`rao revoke` CLI；`revoked` 随登记持久化 | P0 走回环一次性命令，不走管理帧；管理帧随 `rao-link/2` 来（§6.5） |
| 5 行上限 | Registry 与 daemon 本地端口：注册前 32 KiB、注册后 1 MiB；relay 补上整行检查 | 不是 64 KB（§6.6 已更正）；relay 原本就有 4096 字节上限，缺的只是检查形态 |
| 6 握手前超时、连接数上限 | 10 秒、全局 1024、单 IP 32 | 没有加确认超时：旧 daemon 要 15 秒才发首帧（§6.6） |
| 7 确认后替换 | 第一帧合法数据帧即确认；重放的握手顶不掉在线链路，有用例 | |
| 8 进程树 | Windows 与 Linux 上各有 4 个用例通过；cancel 能打断运行中的步骤 | 父进程先退出后的孤儿回收不了（§11.4）；macOS 未验证 |
| 9 发起端心跳 | 注册即 ping，之后 15 秒一次，45 秒没有 pong 重拨；daemon 改为注册即 ping | `linkAlive()` 改为收到第一个 pong 之后才为真 |

实施中发现、要带进后面阶段的：

- **`write()` 后立刻 `destroy()` 会丢最后一帧**。关闭时若还有未读的入站数据，
  内核发 RST 并丢弃发送缓冲。这条是按 TCP 语义推断的，没有在 Linux 上实测；
  修法本身无害，Registry、relay、daemon 的拒绝路径都已改成 `end()` 加兜底
  `destroy()`。不改的话 `NODE_REVOKED`、`FRAME_TOO_LARGE` 这些新错误码对端
  根本收不到。进 §17.1 的新增不变量。
- **被拒绝的连接必须作废**。relay 里被拒绝的连接还能换一个合法 join 再进来，
  已修；Registry 有同样的守卫。
- **Windows 上以引号开头的步骤命令会失败**。既有缺陷，未修，排进 P2（§11.4）。
- **Job Object** 排进 §11.6。
- 混布：v1.1.8 的 daemon 对上新 Registry，每次重连后头 15 秒不可路由；节点
  模式不自动下发运行时，设备要手工更新 `src/runtime/*.mjs`。其余方向没有影响。
- 升级后 `rao pair` 只能在 Registry 所在机器上执行。
- 真机闸门抓到的：握手前超时的定时器只在注册成功时清除，一次性配对连接
  关闭后 10 秒照样触发并打误报日志。已改成连接关闭即清除（`b4f3956`）。

仍然欠着的：macOS 上的一切；Windows 引号开头的步骤命令（P2）；Job Object
（§11.6）。AGENTS.md 按计划没动。

### 19.3 P1 实施记录（2026-12-14）

P1 在分支 `feature/v2.0.0` 上分六个提交：P1-a 基础件（`f63b0fd`）、P1-b 派发
即落盘与恢复（`58dfc49`）、测试平台化修正（`be5a461`）、P1-c core 进程
（`ab7e607`）、P1-d MCP over HTTP 与 stdio 桥（`e4542c2`）、P1-e CLI
（`90974b1`）、P1-f CI 矩阵与文档。Windows 上 311 个用例；Linux（Ubuntu 20.04，Node 20.20.2）在 P1-f 最终快照上
同样 311 个用例全绿，`core-verify.mjs`（含 `[::1]:9730`）与 `cli-verify.mjs`
均 PASS；类型检查与构建通过。闸门：`core-verify.mjs`（真实 core 进程，
30 项）、`cli-verify.mjs`（CLI 生命周期与版本握手，20 项）、
`recovery-verify.mjs` 与 `run-verify.mjs` 在真机 `diablo-100` 上通过（这两个
脚本依赖 P1 的 SSH 传输，P2 随 SSH 移除，真机验证改由 §19.4 的链路流程承担）。
**macOS 没有在本机跑过**：CI 矩阵（`.github/workflows/ci.yml`，三平台 + 两个
进程闸门）已写好，尚未在 GitHub 上运行。

| 项 | 结果 | 与计划的出入 |
|---|---|---|
| 单实例 | 端口即互斥量：9730/9731 依次绑 `127.0.0.1` 与 `::1`（一个 `http.Server` 不能监听两次，故各一个 server 同一个 handler）；两个 core 并发启动时第二个探测到 health 后打印端口退出 0；被非 rao 程序占用则报错退出 1；Windows `EACCES` 给 excludedportrange 提示 | `runtime.json` 仍是发现用；health 额外带 `service: "rao-core"` 以便与任意 200 响应区分 |
| 本地 API（§9.1） | `/api/health` 免鉴权；其余全部 Bearer 本地 API token；Host 必须回环名、Origin 必须是本地 UI（或不存在）、`Sec-Fetch-Site: cross-site` 拒绝；统一信封 + 稳定错误码；SSE `?afterSeq=` 续传，被裁剪的区间回 snapshot | 新增 `POST /api/admin/token/rotate` 与 `PUT /api/config` 的 JSON merge patch 语义；`operationId` 复用异参给出新错误码 `OPERATION_ID_CONFLICT`（409） |
| MCP over HTTP（§9.2） | 每会话一个 `McpServer` + `StreamableHTTPServerTransport`（`enableJsonResponse`）；Bearer MCP token，本地 API token 被拒；初始化应答的 `clientInfo.name` + session id 记为 goal 的 `origin`；空闲 30 分钟回收会话；9 个工具的 name/签名/结果形状沿用 v1 | SDK 的 DNS rebinding 选项已弃用，Host/Origin 检查自己做；MCP 错误仍放在工具结果的 `{error, code, retryable}` 里（v1 形状） |
| stdio 桥（§9.2） | `rao mcp` 只做转发；读泵死亡或 stdout 出错 `exit(3)`；坏 JSON 回 parse error；core 不可达回可重试错误；版本偏斜时读告警、变更型调用拒绝并提示 `rao restart` | 原先 CLI 里的嵌入式 MCP server（`src/mcp/server.ts`）不再从 CLI 可达，模块保留到 P2 与 SSH 一起删 |
| 统一链路 NodeLink | `RegistryClient` 移到 `src/core/nodelink.ts`，新增 `status()`、`state/nodes` 事件、发送计数到上限前重拨；旧导入路径保留为 re-export | P1 仍跑 v1 的注册线（`noise-ik-v1`）、身份仍是 v1 的 `node-key.json` / `master-token`；`rao-link/2` 在 P2 |
| 派发即落盘与恢复（§15.1） | 派发即写记录；`running` 在发给执行端之前落盘；其余状态变化 ≤1 秒；终态立即写并带事件流。重启后 `recover()` 对非终态 goal 走 `openResumeSession` 重连，**从不重发**；恢复预算 10 分钟按时间而非次数；执行端回 `unknown goalId` 立即失败 | 盘上是 `queued` 的 goal 说明它从未离开本机（`running` 先于发送落盘），重启后直接 `failed`；设备不在目录时等待目录刷新（每 5 s，至预算用完）而不是立即判死 |
| drain 与版本握手（§15.4） | `POST /api/admin/drain` 先拒新单（`CORE_DRAINING`，可重试）再应答；运行中的 goal 等 `drainTimeoutSec`，超时取消并回收；释放链路、落账本、删 `runtime.json`。CLI 主版本不同或比 core 新：写命令拒绝并提示 `rao restart`，读命令告警，`stop/restart` 永不被拒 | `rao stop` 的 drain 期间 goal 被取消时错误信息保留真实原因（`forceCancel` 会把原因写进 `error`） |
| 状态清理与回执持久化（§15.5） | 内存里终态 run/DAG 1 小时或 500 条淘汰，磁盘记录兜底；`state/ledger.json` 24 小时 / 1 万条；磁盘 goal/DAG 记录 30 天或 2000 个（只删终态），遗留 `.tmp` 1 小时后删 | 启动时清理一次，之后每小时一次；损坏的账本文件视为空账本，不拒绝启动 |
| 工具环境快照（§13.5） | `core/env.json` 保存 `PATH`（+Windows `PATHEXT`）；`rao env refresh` 经 API 或直接写文件；`executor.env` 覆盖语义与子进程环境构造函数已就位 | **P1 尚未被执行端使用**：执行端还在远端 SSH daemon 里，core 内的 executor 随 P2 来 |
| `rao run` 走 core | CLI 只调本地 API（`origin` 为 `rao-run`），轮询 `/api/goals/:id` 至终态；找不到 core 时按 §13.6 自动拉起 | 输出里多了 `goal <id> dispatched to <device>` 一行 |
| 自动拉起（§13.6） | `rao mcp`、`rao run` 在无 core 时以 detached 方式拉起 `rao core --quiet`（继承状态目录与环境），最多等 10 s；`managedBy: service` 与 `autoStart: false` 时不拉起并说明原因 | `rao start` 用 15 s 等待；`managedBy: service` 时提示走服务管理器（`rao service` 命令在 P3） |
| CI 矩阵 | `.github/workflows/ci.yml`：ubuntu / windows / macos，Node 20，`npm ci` → typecheck → build → test → `core-verify.mjs` → `cli-verify.mjs` | 尚未在 GitHub 上跑过；macOS 本地未验证 |

实施中发现并修掉的（都带用例或闸门）：

- **本地面每个请求都 500**：路由匹配用了 `matchAll` 而正则没有 `g` 标志——
  只有真实进程冒烟（`core-verify.mjs`）抓到的，单测还没写到那里。
- **`wrap()` 只在加密会话上计帧数**：明文注册链路的发送计数永远为 0，
  nonce 回绕保护不生效。改为连接上的每一帧都计数。
- **嵌套配置段缺失被当成必填**（`executor.workspace`）：补上 `section()` 包裹；
  键顺序不稳定曾让 `restartRequired` 误报 `node`，改为结构化比较并固定键序。
- **`remote_status` 的 goalId 直接拼进文件路径**：`../../x` 可读状态目录外的任意
  `.json`。所有按 id 读写的记录都限制为文件名字符。
- **失败的 submit/attach 不关闭链路**：每次失败泄漏一条 SSH 连接（恢复重试、
  离线设备）。`connectAndStart` 失败即关闭；daemon 的 `unknown goalId` 变成
  `GOAL_NOT_FOUND`，恢复立即结束而不耗完预算。
- **`devices_list` / 设备接口把 SSH 密码交给模型**（v1 遗留）：core 的设备列表
  只给 `authConfigured`，绝不带 `auth`。
- **长驻进程的 `auto` 传输选择**：v1 每进程探测一次 daemon，失败就永久退回
  spawn 模式（不可 attach）；core 里这意味着开机时设备不在线就永远失去恢复
  能力。改为按设备决策且 5 分钟后过期；设备不可达不触发回退（`detail.unreachable`）。
- **`spawn` 模式的 `canResume`**：不可恢复的传输在恢复时立即回 `GOAL_NOT_FOUND`
  而不是伪装成可重试的链路错误。
- **`OperationLedger` 冲突错误没有错误码**：新增 `OPERATION_ID_CONFLICT`。
- **`setState` 对同状态重复记日志**：只有状态迁移才进 `run.log` / SSE。

仍然欠着的：macOS 一切（等 CI 首次运行与真机）；执行端策略与 `rao-link/2`、
bundle、`rao migrate`（P2）；Web UI、安装器、`rao doctor` 平台检查与
`engines >=20.19.0`（P3）。AGENTS.md 按计划没动（P2 随命名与传输修订）。

### 19.4 P2 实施记录（2026-12-14）

P2 在分支 `feature/v2.0.0` 上：代码提交（rao-link/2、server、bundle、管理帧与
机上 CLI、core 内 executor 与执行策略、`rao join`/`rao migrate`、删除 SSH 与
配对）+ 本规范与文档提交（AGENTS.md §17.1、TEST-POLICY §17.2、CI 增加
`cluster-verify.mjs`）。Windows 上 **225 个用例**全绿（P1 的 311 个里随 SSH /
daemon / pairing 一起删除的旧用例由新用例取代）；Linux（Ubuntu 20.04，Node
20.20.2）在最终快照上同样 **225 个用例**全绿。进程闸门：`core-verify.mjs`
（30 项）、`cli-verify.mjs`（20 项）、`cluster-verify.mjs`（17 项，真实进程：
server init → bundle → join → 两个 core → `rao run` → 硬杀发起端 core 后恢复 →
revoke → audit）在 Windows 与 Linux 上都全部通过。**macOS 仍未在本机跑过**；
CI 矩阵已包含三个进程闸门，尚未在 GitHub 上运行。

| 项 | 结果 | 与计划的出入 |
|---|---|---|
| 链路 v2（§6） | 注册首行 `{cmd:"register", link:2, nodeId, sec:"noise-ik-v2", e, s, pl}`，token/roles/caps/version 全在加密载荷 `pl`；prologue `rao-node-link|v2|<nodeId>`；已登记节点公钥必须一致（`IDENTITY_MISMATCH`）；首次登记/撤销后重新登记凭 bundle token；确认：`confirm` 帧（首个加密帧）→ `ready` → 才替换旧连接，5 秒未确认销毁；被替换的一侧进入 `conflict` 状态 10 分钟不重连，`revoked` 永久停止；重放 ephemeral 直接拒绝；v1 节点回 `LINK_VERSION_UNSUPPORTED` 并入审计；ping 15 s / 45 s pong 重拨，退避 0.5→30 s 带抖动，帧计数到 2^31 前重拨；server 每 30 s ping，90 s 无 pong 判离线 | server 的 `registered` 仍是明文 ik2 回复 `{type:"registered", e, pl}`，`pl` 加密 `{nodeId, roles, serverVersion, session}`；node 的 `version` 放在加密载荷里（注册明文只有握手字段）；ephemeral 重放用 10 分钟 / 5 万条窗口 |
| bundle（§7） | `rao-join://<base64url(JSON)>`（v2/srv/pub/fp/tok/nid/roles/exp）；`fp = rao-fp:xxxx-…` 由 pub 的 sha256 前 8 字节推出，解析时校验一致；server 只存 token 的 sha256；单次使用、24 小时 TTL、绑定 nodeId；错误码 `JOIN_BUNDLE_INVALID` / `JOIN_TOKEN_EXPIRED` / `JOIN_TOKEN_USED` / `IDENTITY_MISMATCH` / `NODE_REVOKED`；撤销后用新 bundle 重新登记同一 nodeId 会清 `revoked` 并接受新公钥 | 已用 bundle 保留 `usedAt`（不删记录）以区分「已使用」与「未知」；`bundles.json` 不存明文；`server.json` 增加可选 `link.publicAddress`（bundle 的 `srv`） |
| 管理帧与机上 CLI（§6.5 §14.2） | `admin` 角色节点走链路、`local-admin` 走回环 + `local-admin.token`，同一套 op：`overview`、`nodes.list`、`nodes.revoke`、`bundles.create/list/revoke`、`goals.list`、`audit.tail`；角色不符 `ROLE_DENIED` 并入审计；`bundles.create` 按 `adminReqId` 10 分钟去重；`rao server init/status/nodes/bundle/revoke/admin-reset/audit`、`rao server` 前台、`rao-server` 入口、`rao registry` 别名 | `rao server status/nodes/audit` 输出 JSON；`bundle` 把 bundle 文本写 stdout、说明写 stderr；审计为 JSON Lines 10 MB×5；`init` 可在没有 admin 节点时签发 admin bundle（`--admin-node` 缺省取主机名） |
| 路由与台账（§6.4） | `route-goal` 仅 `initiate`；信封补 `initiatorId`/`provenance`/`hopBudget`；最多等 3 秒执行端 `goal_accepted/goal_rejected`（拒绝带回执行策略的稳定码并删除台账）；同 goalId 异发起方/目标 `GOAL_CONFLICT`；事件只从该 goal 的执行端路由回发起方（其余审计 `route_denied`）；`route-steer/cancel` 只能由发起方，转成执行端 `inject`；`route-status` 依赖台账；`route-attach` 在台账缺失时挂起 ack 直到 `attached.initiatorId` 与发起方一致才重建台账，不一致回 `GOAL_CONFLICT` 且不建台账 | 执行端对同一 goalId 的去重：运行中回 `goal_accepted`、已结束回 `goal_accepted` + 重放事件与 `goal_status`；`route-status` 在台账丢失时直接拒绝（不猜目标） |
| executor 进 core（§11 §15.2） | core 直接 `import` `rda.mjs` 的 `GoalEngine`；六步执行策略在 `src/core/policy.ts`：initiator、agent/`claudeAutoApprove`、ensureWorkspace、workspace 默认/存在/白名单、ensureWorkspace.path、步骤路径字段（cwd/artifacts/paths/wait_file.path/success.fileExists）；路径规范化：`~`、resolve、最近存在祖先 realpath、`path.relative` 包含判断、Windows 小写与分隔符、符号链接逃逸被拒；规范化后的绝对路径写回交给引擎的拷贝；接单即写 `state/exec/<goalId>.json`；重启扫描 `running` 合成 `failed` 结果（`EXECUTOR_RESTARTED`）供 attach 取到；`inject` 收据、`status` 快照、`attach` 重放（带 seq）、`cancelAll` drain | 执行策略拒绝统一为 `goal_rejected`；`executor.workspace.allow` 为空时启动告警并对所有 goal 回 `WORKSPACE_DENIED`；`~` 先展开再按白名单判定（白名单项也可含 `~`）；`env` 快照与 `executor.env` 覆盖传给引擎的 shell 步骤与 `claude` 子进程（rda.mjs 新增 `env` 选项） |
| 接入与迁移（§7.5 §18） | `rao join <bundle> [--yes]` 校验格式/指纹/过期，写 `core/credentials.json`（nodeId/priv/pub/serverPub/roles/一次性 enrollToken）与 `core/config.json`（node.name/roles、server.url）；含 `execute` 时打印白名单/开关提示；同一 nodeId 重接入保留密钥；core 在注册成功后丢弃 `enrollToken`。`rao migrate [--runs <dir>] [--devices <file>]`：node-key→credentials（masterPub→serverPub、丢 enrollmentToken）、registry-noise→server/server-key.json、nodes-noise→server/nodes.json（revoked/createdAt）、master-token/nodes/daemon 文件丢弃、`~/.rao/goals` 只搬终态、`--runs` 导入终态 goal、`devices.json` 只列出并提示删除；幂等 | `migrate` 不覆盖已存在的 v2 身份/密钥，旧 node-key 留在原处并在 notes 里说明；`--runs` 导入的记录 `origin: null` |
| 移除清单（§16） | 删除 `src/transports/*`、`src/provision.ts`、`src/runtime/rda_daemon.mjs`、`src/mcp/server.ts`、`src/registry/client.ts`；`devices.json` 读写 / keyring / `passwordOf` / 配对码 / `rao pair` / `rao revoke` / `rao devices` 全部移除；`DeviceRegistry` 改为纯内存的节点目录（链路刷新）；package.json 移除 `ssh2`、`keyring`、`@types/ssh2` | `registry-web` 等 v1 专属用例随旧 server 删除；`rao doctor` 暂时只打印 Agent + core/链路状态（平台检查在 P3）；`rao setup` 仍写 stdio 桥入口 |
| Windows 引擎修复（§11.4） | `shellInvocation` 在 Windows 上给整条命令再包一层引号（`cmd /d /s /c "…"`），以引号开头的可执行路径不再被 `/S` 截断；`tests/shell-invocation.test.ts` 在 Windows/Linux 上验证引号开头、管道/`&&`、退出码与环境变量 | 引擎同时新增 `runShell(..., env)` 与 `GoalEngine(goal, {env})` |

实施中发现并修掉的（P2 新增）：

- **`rao server` 绑定随机端口**：`start()` 里 `portOverride ?? this.port ?? parsePort(bind)`
  的 `this.port` 初值是 0，`0` 让 `listen` 变成任意端口；`splitHostPort` 又把配置
  里的 `:0` 用 `|| 9700` 变成 9700（测试并行抢占 9700）。两处都改为把 0 当作
  合法的「任意端口」。
- **commander 选项遮蔽**：父命令 `rao server` 与子命令都定义了 `--data-dir`，
  父命令的副本优先，`rao server init --data-dir X` 被静默忽略并写进默认
  `~/.rao/server`。子命令合并 `command.parent.opts()`。
- **`persist` 异步落盘丢写**：node/bundles 文件由 fire-and-forget 写入，授权响应
  发出时文件可能还没落盘；改为同步原子写（`writeFileAtomicSync`）。
- **node 目录刷新**：发起端只在 link `live` 时刷新一次目录，先上线的节点看不到
  后上线的节点。`listDevices`/`dispatch`/恢复重试都会在链路存活时刷新；`listNodes`
  超时回 `null` 而不是空目录（避免把超时当「没有节点」清空目录）。
- **`rao server` 状态页的 XSS**：沿用 v1 的内联 HTML 拼接节点字段，改为
  `textContent` 构建表格。
- 测试环境：undici 的 keep-alive 连接池在端口复用时可能复用上一个 server 的
  死连接，核心 HTTP 测试的 `call()` 在 fetch 失败时重试一次。

真机记录（2026-12-14，Linux 设备 `diablo-100`，Ubuntu 20.04，Node 20.20.2；
Windows 发起端 192.168.0.18）：`rao server init` + 前台 `rao server`（9700）在
Windows 上；`rao server bundle` 分别签发 `win-init`（initiate,admin）与
`diablo-100`（execute）；Linux 上 `rao join` + `rao core` 经局域网拨入并
`live`（注册成功后一次性 token 已丢弃）；Windows 上 `rao run --device diablo-100
'echo cross-machine-v2-ok'` 由 Linux core 内 executor 执行并返回 success；`rao
server revoke diablo-100` 后设备侧日志显示 `NODE_REVOKED … revoked:true`，随后
dispatch 失败 `NODE_OFFLINE`。另外 Linux 工作副本里本机的 `cluster-verify.mjs`
（两个 core + server 同机）17 项通过。系统级常驻（systemd 用户单元 / linger）
与安装器留到 P3。

仍然欠着的：macOS 上的所有验证（等 CI 首次运行与真机）；P3 的 Web UI、三平台
安装器、`rao doctor` 平台检查、`engines >=20.19.0`、部署文档其余章节。

### 19.5 P3 实施记录（2026-12-14）

P3 在分支 `feature/v2.0.0` 上：代码提交（本地 API 补齐、本地 UI 静态托管、
Vite + Preact 前端、三平台服务安装器、`rao doctor` 平台检查、`rao ui`、
`engines >=20.19.0`）+ 文档与 v2.0.0 版本提交。Windows 上 **262 个用例**
（含 `tests/installers.test.ts` 16、`tests/doctor.test.ts` 10、
`web/src/app.test.tsx` 6、`tests/server-cli-config.test.ts` 1，以及
`tests/core-http.test.ts`、`tests/core-cluster.test.ts` 的 P3 增量）全绿；
Linux（Ubuntu 20.04，Node 20.20.2）在最终快照上同样 **262 个用例**全绿。进程闸门：
`core-verify.mjs`（32 项：新增 GET / 的 UI/CSP 与模块资源检查）、
`cli-verify.mjs`（20 项）、`cluster-verify.mjs`（17 项）在 Windows 与 Linux
上全部 PASS；`npm run build` 末尾由 `scripts/check-web.mjs` 检查 CSP 构建规则。
**macOS 未在本机验证**；CI 矩阵已覆盖三平台（Node 20.19.0、`typecheck` 含
`web/tsconfig.json`、`build` 含 vite 与 CSP 检查、全部用例与三个闸门），尚未在
GitHub 上实际运行。

| 项 | 结果 | 与计划的出入 |
|---|---|---|
| 本地 API 补齐（§9.1 §10.1） | `POST /api/join`：运行中的 core 校验 bundle 后写凭据/配置并 relink，无需重启；有执行中 goal 时拒绝；注册成功后丢弃一次性 `enrollToken`。`ANY /api/remote/<op>` 经 `NodeLink.adminCall` 转发管理帧（非 admin 节点由 server 回 `ROLE_DENIED` → 403）。`GET /`、`/index.html`、`/favicon.svg`、`/assets/<safe>` 由 core 从 `dist/web` 托管（免 token；Host 校验先于静态；HTML 带 CSP `default-src 'self'; frame-ancestors 'none'`，`nosniff`/`no-store`/`no-referrer`）。`src/core/httpguard.ts` 补齐 v2 错误码的 HTTP 状态映射 | 所有 API 响应仍经 Redactor 脱敏，**唯一例外**是 `/api/remote/bundles.create` 的一次性签发响应（否则 UI 拿到的是 `rao-join://***`，无法复制 bundle；日志、状态与其余接口仍脱敏；已写入 AGENTS.md §3 与 §9.1 注记） |
| Web UI（§10） | `web/`：Vite 5 + Preact + TypeScript SPA，构建到 `dist/web`（按内容哈希的资源名，关闭 modulepreload polyfill）。页面：本机、节点、Goal（派发表单、SSE 事件流、cancel/steer）、报告 / DAG、配置（PUT 合并）、接入（提交 bundle）、日志、Server 管理（overview、节点撤销、bundle 签发/撤销、audit 尾部）；`rao ui [--no-open]` 确保 core 后打印/打开 `http://127.0.0.1:<port>/#token=…` | `#token=` 写入 `sessionStorage` 后用 `history.replaceState` 从地址栏移除；组件测试 6 个（jsdom + `@testing-library/preact`）；不引入浏览器端到端测试框架（按 §10.4，端到端走 §20 手工清单）；`scripts/check-web.mjs` 拒绝内联脚本、内联事件属性与缺失资产 |
| 三平台安装器（§13.1–§13.4） | `rao service install` / `uninstall`：`--role node`（或 `server`）、`--at logon`（或 `startup`）、`--account`、`--home`、`--data-dir`、`--config`、`--task-name`、`--dry-run`。Linux：节点写 `~/.config/systemd/user/rao-core.service` 并 `systemctl --user enable --now`；server 建 `rao` 用户、写 `/etc/systemd/system/rao-server.service`（`--config /etc/rao/server.json --home /var/lib/rao`，ProtectSystem/ProtectHome/PrivateTmp/PrivateDevices/NoNewPrivileges/RestrictAddressFamilies）。macOS：LaunchDaemon/LaunchAgent plist（节点 `com.rao.core`，server `com.rao.server`，UserName、RunAtLoad、KeepAlive）。Windows：UTF-16LE BOM 的任务计划 XML（`conhost.exe --headless`、`ExecutionTimeLimit=PT0S`、电池不停止、`RestartOnFailure` PT1M ×3、`StartWhenAvailable`、`IgnoreNew`），`schtasks /Create /XML /F`，节点以 `/Run` 启动，server 加 TCP 9700 防火墙规则（仅 node.exe）。`--home` 同时把 CLI 的 `RAO_STATE_DIR` 指向该目录并写入 PATH/PATHEXT 快照；节点写 `managedBy=service`，安装前 drain 停止已有 core；卸载前先 drain（任务计划的结束不会干净终止子进程）再移除并恢复 `managedBy=none`，数据保留；`rao start`/`stop`/`restart`/`status --role server` 操作 server 服务 | 安装器在 `--dry-run` 下不触碰系统且输出生成的产物；`rao start` 对 `managedBy=service` 的节点改走服务管理器（不再自行 spawn）；server 安装准备 `server.json`（缺省默认值）与数据目录；Windows 任务 XML 必须以 UTF-16LE BOM 写出（`schtasks` 对 UTF-8 XML 报编码错误） |
| `rao doctor` 平台检查（§13.7） | 通用：配置解析与键路径、凭据文件/权限（POSIX 0600）、v1 残留（node-key/master-token 等）与 `config/devices.json`、core 存活/版本握手/draining、链路状态（仅配置了 server.url 时）、core 未运行时的端口占用、环境快照过期；Linux：systemd 用户单元、linger；macOS：白名单含受保护目录、本地网络隐私特征（链路 `EHOSTUNREACH` 且 server 同网段）、LaunchAgent + 同网段提示；Windows：系统代理是否绕过回环、`netsh` 保留端口段是否含 9730/9731、任务计划 XML 关键设置、server 模式的 `icacls` ACL；任一 fail 时退出码 1 | doctor 先打印本地 Agent 注入状态，再输出 `=== rao ===` 检查；平台检查经可注入的 `exec`/`findCore` 在任意宿主测试；POSIX 权限检查只在非 win32 宿主执行；`rao doctor` 的命令帮助仍是一句话概要 |
| `rao ui`、engines 与 CI（§10.4 §13.6） | `rao ui` 确保 core（遵守 `autoStart`/`managedBy` 边界）后打印/打开带 fragment token 的 URL；`package.json` `engines.node >=20.19.0`，CI 使用 Node 20.19.0；CI 跑 `npm run typecheck`（tsc + `web/tsconfig.json`）、`npm run build`（tsc + runtime + vite + `check-web`）、`npm test`（含 web 组件测试）与三个进程闸门 | 删除 `package.json` 中指向已不存在产物的旧 `exports`（`.` → `dist/index.js`、`./mcp` → `dist/mcpServer.js`） |

实施中发现并修掉的（P3 新增）：

- **统一脱敏把一次性 bundle 也打码**：`LocalApi` 的 `ok()` 对所有 JSON 响应套
  Redactor，`/api/remote/bundles.create` 返回的 `rao-join://…` 变成
  `rao-join://***`，UI 无法复制 bundle。改为该签发响应走 `okRaw`（唯一例外，
  写入 AGENTS.md §3 与 §9.1），日志仍脱敏；`tests/core-cluster.test.ts` 断言该响应
  可解析为 bundle 且日志中不出现 token 文本。
- **POSIX 测试夹具权限**：`doctor` 健康节点用例原先以默认 0644 写
  `credentials.json`，Windows 无权限检查所以通过，Linux 上被真正的 0600 检查
  判 fail；夹具在 POSIX 上显式 chmod 0600。
- **Windows 任务卸载残留 core**：`schtasks /End` 结束任务调度器看到的进程，
  不保证终止其启动的 node 进程，卸载后 core 仍占端口；卸载节点前先用本地 API
  drain 停止 core（`--home` 也用于定位该状态目录）。
- **Windows 任务 XML 编码**：`schtasks /Create /XML` 对 UTF-8 文件报
  `unable to switch encoding`；改为 UTF-16LE BOM + `encoding="UTF-16"` 声明。
- **Windows 任务无窗口**：动作包装为 `conhost.exe --headless node.exe
  dist/cli.js core`（避免交互式登录任务弹出控制台窗口）。
- **server CLI 忽略 `--config`**：`rao server init` 始终读写
  `<data-dir>/server.json`，系统级安装（`/etc/rao/server.json` +
  `/var/lib/rao`）时 `--public-host` 写不到服务实际加载的配置；init 与机上管理
  CLI 改按 `--config`（缺省 `<data-dir>/server.json`）读写配置，数据文件仍在
  data dir。新增 `tests/server-cli-config.test.ts`。
- **系统级 server 的文件归属与读取**：init 以 root 运行时数据文件为 root 所有
  0600，`User=rao` 的服务读不到。installer 对 Linux/macOS server 执行
  `chown -R <account> <dataDir>` 并把非机密的 `server.json` 写成/设为 0644
  （`loadServerConfig` 与 init 新建配置也用 0644）；Windows server 安装追加
  `icacls <dataDir> /inheritance:r /T` 只保留 SYSTEM、Administrators 与任务账户，
  启动类非 SYSTEM 账户的 LogonType 用 S4U（不保存密码）。

真机与浏览器验证（2026-12-14）：

- **Linux / systemd 用户单元 + linger**（`diablo-100`，Ubuntu 20.04，
  Node 20.20.2）：临时状态目录 `rao service install --home …`，单元
  enabled/active，core 运行；新开一条 SSH 会话仍看到同一 pid（linger 生效，
  验证时开启了 `Linger=yes`）；`rao doctor` 各项 ok；`rao stop` drain 后服务
  inactive、`runtime.json` 移除；`rao start` 经 systemd 拉起新 pid；`kill -9`
  后 `Restart=on-failure` 自动拉起新 pid；`rao service uninstall` 停止并移除
  单元、数据保留。验证结束后已移除临时目录与单元并恢复 linger 设置。
- **Windows / 任务计划**：临时 `--home` 下 `rao service install` 生成 UTF-16 XML
  并 `schtasks /Create`、`/Run`，任务 `rao-core` 启动 core
  （`conhost --headless`），`rao doctor` 检查项通过；`rao stop` drain 后
  `runtime.json` 消失；`rao service uninstall` 先 drain 停止 core 再删除任务
  （`schtasks /Query` 确认任务不存在）。
- **浏览器端到端（Windows，内置浏览器 Chromium 内核）**：临时
  `rao server init --admin-node … --public-host 127.0.0.1:9700` 与前台 server；
  管理员节点与执行节点各用独立状态目录的 core；浏览器打开 `rao ui` 给出的
  `#token=` 地址：首页显示 nodeId/角色/链路 live；节点页显示目录；Server 管理页
  经链路显示 overview、节点、bundles、审计；在 UI 的「签发 bundle」表单为
  `ui-exec` 签发 bundle，复制文本用 `rao join` 接入独立目录的 core；在 UI 的
  「Goal」页向 `ui-exec` 派发 `echo ui-browser-ok`，SSE 实时显示 `step_result`
  （stdoutTail `ui-browser-ok`）与 `done`；刷新页面后 token 从 sessionStorage
  恢复（地址栏无 token）；在 Server 管理页点击撤销 `ui-exec` 并在原生 confirm
  中确认后，server 节点目录显示 `online:false, revoked:true`，执行端链路被切断。
  临时 server、core 与状态目录已清理。
- **未验证**：macOS 上的所有内容（launchd、Local Network Privacy、受保护目录、
  全量用例）；Windows 任务计划的桌面无窗口、断电与睡眠唤醒后的恢复只验证了
  XML 设置与任务生命周期，未做真实断电/睡眠实验；GitHub Actions 尚未运行；
  Chromium 以外的浏览器未测试。

### 19.6 评审修复与 Web 管理页完成（2026-12-17）

针对代码评审提出的 P1/P2/P3 项与 Web 管理页可用性完成一轮修复；代码在
`feature/v2.0.0` 上追加提交。Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）
均为 **273 个用例**（25 文件）全绿；三个进程闸门全部 PASS；Web 构建通过 CSP
检查。

| 评审项 | 修复 |
|---|---|
| P1 executor 内存中的 goal 永不释放 | `Executor` 增加与 orchestrator 同口径的终态保留（`runsMaxTerminal` 500 + `runsRetentionMs` 1 小时，可由构造选项覆盖），`finishGoal` 与周期定时器调用 `sweep()`；`recover()` 只为 `running` 记录生成 `EXECUTOR_RESTARTED` 并写回，终态记录留在磁盘不加载进内存；`attach`/`status`/`inject` 与重复 `goal` 去重未命中内存时同步懒加载 `state/exec/<goalId>.json`（被淘汰后的重复派发仍只重放、不重跑）；`writes` 中已落盘的 Promise 及时清理 |
| P2 list-nodes 无角色门槛、泄露主机信息 | `handleRoute` 中 `list-nodes` 先检查角色：仅 `initiate` 或 `admin` 可读；只有 `execute` 的节点收到 `ROLE_DENIED` 并写 `route_denied` 审计。`service.refreshNodes()` 对非 `initiate`/`admin` 节点直接返回空，避免发起被拒请求（真机测试曾看到 execute 节点触发一条 `route_denied` 审计，据此补上） |
| P2 error 帧在归属校验前清理 pendingAttaches | `ledgerRoute` 的 `error` 分支只在 `pendingAttach.target === fromNodeId` 或 `ledgerEntry.targetId === fromNodeId` 时动作；否则不清理挂起项、不转发，并写 `route_denied` 审计。新增回归测试：第三个节点伪造 error 帧不能打断合法 attach |
| P3 node 侧仍用无上限 readline | `NodeLink` 改用 `src/wire.ts` 的 `attachLineReader`：注册前 `preAuthLineMax`（32 KB），注册后 `lineMax`（1 MB），超限断链并记录 `line too long`；新增超长行测试 |
| P3 关联 ID 可猜 | `NodeLink` 的 `routeAckId`/`ack`/`adminReqId` 改为 `randomBytes(16)` 128 位随机后缀（保留前缀与时间戳便于排查），不再用 `Math.random` 6 位 base36 |
| P3 adminReqDedupe 只增不删 | 每次管理操作清理已过期条目，并限制最多 1000 条；去重窗口可由 `adminDedupeTtlMs` 覆盖（测试用 40 ms 验证过期后重新签发与清理） |

同轮补齐的协议/接口细节：

- `PUT /api/config` 的 JSON merge patch 改为 RFC 7386 语义：`null` 删除对象键
  （此前无法删除 `executor.env` 的某个覆盖项）；`executor` 配置保存后对运行中的
  executor **立即生效**（`Executor.reconfigure(policy, env)`），`restartRequired`
  只保留 `node`/`server`/`core`；`env refresh` 也会让 executor 采用新快照；
  修复了初始即已加入的节点在 `/api/join` 重连后 executor 仍向旧 `link` 发帧的
  问题（`Executor.setSend`）。
- `GET /api/goals/:id` 的实时快照补充 `objective`/`workspace`/`agent`；server
  `overview` 增加 `publicAddress`，`nodes.list` 增加 `peer`。
- Web 管理页补齐：
  - **配置**：结构化 executor 表单（白名单每行一个、默认 workspace、发起方、
    builtin/claude、claudeAutoApprove、ensureWorkspace、并发上限、env 覆盖
    JSON），前端校验后经 null 删除补丁提交，保存即生效并提示；只读显示节点身份、
    server pin、核心端口/启动配置、工具环境快照。
  - **Server 管理**：自动刷新（5 s）；概览显示对外地址/监听/数据目录/指纹；
    签发 bundle 支持可选 TTL 与一键复制；节点表显示 peer、版本、host/user/
    workspace、lastSeen、撤销；新增 Server 台账（`goals.list`）与可读审计表。
  - **节点/Goal/日志**：自动刷新；Goal 详情显示 objective/workspace/result/steps，
    SSE 事件按 kind 格式化（started/progress/step_result 的输出/result/state），
    支持 builtin 与 claude 后端派发；报告页支持两份报告对比；接入页成功后立即
    刷新头部并按角色引导配置，提示远端节点可用 SSH 端口转发访问本地面。
  - 角色不满足时隐藏无法使用的标签页（仅 execute：隐藏节点/Goal/Server 管理，
    保留配置/接入/日志等）；本地面请求带 `X-Rao-Client: ui`。
  - Web 组件测试增至 9 个（结构化配置保存与 env 删除补丁、非法 JSON 拒绝、
    Server 管理渲染与签发、接入流程与跳转）。

真机 Web 流程验证（2026-12-17，Windows 管理员 + Linux 执行节点）：

- Windows 上临时 `rao server`（192.168.0.18:9700）与管理员 `rao core`
  （本地端口 9735/9736，roles `[initiate,admin]`）；浏览器打开管理员 UI 的
  Server 管理页，看到概览（对外地址、指纹、节点、数据目录）、节点能力、bundle、
  台账与审计；在页面为 `linux-web` 签发 execute bundle 并复制。
- Linux 设备（`diablo-100`，Node 20.20.2）用该 bundle `rao join`，状态 `live`；
  通过 `ssh -L 9730:127.0.0.1:9730` 隧道打开 Linux 节点本地 UI（只显示 execute
  节点可用的标签页），在「配置」页填写 workspace 白名单 `/tmp/rao-linux-ws`、
  默认 workspace 与 `executor.env` 覆盖 `RAO_WEB_TEST=from-web` 并保存，页面提示
  「已保存并立即生效」；未重启 core（同一 pid），首页显示新白名单，配置文件已
  落盘。
- 回到管理员 UI 的 Goal 页（节点已自动上线），不填写 workspace 直接派发
  `echo web-real-ok-$RAO_WEB_TEST`；SSE 显示 `#2 started host=diablo-pc`、
  `#4 step_result s1 ok · web-real-ok-from-web`、`#5 result success` 与 `done`；
  Server 管理页显示该 goal 台账与审计，证明 Web 配置实时进入真实 executor。
- 另起一个未接入的 Windows `rao core`（端口 9737/9738），在浏览器「接入」页粘贴
  bundle 提交：无需重启即变为 `web-join [initiate] live`，头部与可用标签页立即
  更新。
- 测试后的临时 server、core、SSH 隧道、Linux 目录均已清理。

`feature/v1.1.9-p0-hardening` 分支同步补上同源的 `list-nodes` 角色门槛（仅
`initiate` 可读目录，execute-only 返回 `ROLE_DENIED`；对应测试调整并新增），
提交 `a0d6b83` 已推送。

### 19.7 main 跟进修复（2026-12-18）

先将最新代码（`24d5fae`）fast-forward 合入 `main` 并切换在 `main` 上开发，
随后修复代码评审新发现的三项问题。Windows 与 Linux（Ubuntu 20.04，Node
20.20.2）均为 **277 个用例**（26 文件）全绿；三个进程闸门全部 PASS；CSP 构建
检查通过。

| 评审项 | 确认与修复 |
|---|---|
| P2 管理页轮询写爆审计并挤掉真实审计 | 确认：`handleAdmin` 对每个成功的 admin op 写 `admin` 审计，而 Web「Server 管理」每 5 s 并发调用 5 个只读查询（约 13 MB/天、轮转 5 份不到一天被填满）；`AuditLog.tail` 每次 `readFileSync` 整个最多 10 MB 文件。修复：① 只读 op（`overview`/`dashboard`/`nodes.list`/`bundles.list`/`goals.list`/`audit.tail`）成功不写审计，失败与 `admin_denied` 仍写；变更型 op（`nodes.revoke`、`bundles.create`、`bundles.revoke`）保持写审计；② 新增只读聚合 op `dashboard` 一次返回 overview/nodes/bundles/goals/audit，Web 管理页改用 `dashboard` 并把轮询间隔放宽到 **15 s**（手动刷新仍可用）；③ `AuditLog.tail` 改为从文件尾部按 64 KB 块倒读（最多 8 MB，达到 `n+1` 个换行即停），只解析最后 n 行。 |
| P3 配置页空 initiators 被保存为 `[]`（拒绝所有发起方） | 确认：`parseExecutorForm` 把空输入映射为 `[]`，而 `initiators: []` 表示 nobody。修复：空输入按安全默认 `"*"` 处理；显式输入 `none`（不区分大小写）才保存为 `[]`；`formFromConfig` 遇到已有 `[]` 在输入框显示 `none`，避免打开旧配置点保存时语义漂移；标签与说明写明「*=全部，none=全部拒绝，或逗号分隔 nodeId；留空按 *」。组件测试覆盖 `[] → none → []` 与清空 → `*`。 |
| P3 executor `status`/`attach`/重复 goal 不校验 initiatorId | 确认：请求帧没有发起方身份，executor 直接回放事件。修复：server 转发给执行端的 `inject`/`status`/`attach` 帧补上调用方 `initiatorId`（`goal` 信封已有）；executor 对 `ExecRecord.initiatorId` 逐一校验：`attach` 不匹配返回 `error{code:GOAL_CONFLICT}` 且不发送 `attached`/事件，`status` 不匹配返回 `error{code:ROLE_DENIED}`，`inject` 不匹配返回 `receipt dropped: "not your goal"`，重复 `goal` 不匹配返回 `goal_rejected{code:GOAL_CONFLICT}` 且不重放；server 的 pendingAttach 错误应答沿用执行端返回的 `code`。单测覆盖正确发起方仍可回放、入侵者拿不到事件。 |

验证：

- 新增 `tests/audit.test.ts`（2000 行跨块尾部读取、无尾换行文件）；`tests/server-v2.test.ts`
  新增只读不审计/`dashboard`/变更审计与非只读断言；`tests/executor.test.ts` 新增
  归属拒绝测试；`tests/core-cluster.test.ts` 调整审计断言并验证 `bundles.create`
  仍被审计；`web/src/app.test.tsx` 增至 10 个测试。
- 真实 server 冒烟：临时 `rao server init` + 前台 server，连续执行
  `rao server status` / `nodes` / `audit`（只读）后 `audit.log` 的 `admin` 条目为
  0；执行 `rao server bundle`（变更）后为 1，记录为 `op:"bundles.create"`。

### 19.8 节点服务安装与审计显示补丁（2026-12-18）

审查并合入外部补丁 `0003-v2-node-service-install-and-audit.patch`（基线
`461233a`）。逐项确认所述问题在当前 `main` 存在，补丁方向正确；合入时修正了
补丁中的几处遗漏/时序问题。

确认并修复的问题：

| 问题 | 修复 |
|---|---|
| root 安装 node 服务后 `~/.rao/core/{config,env}.json` 变为 root 0600，LaunchDaemon 读不了 | macOS root node 安装在 `bootstrap` 前 `chown -R <user> <stateDir>`；cmdServiceInstall 成功/失败路径也会把状态目录交还用户（POSIX root 时） |
| sudo 重置 `USER=root`，LaunchDaemon `UserName` 写成 root | 新增 `resolveServiceUser(env, {platform, account, isRoot})`：优先 `--account`（POSIX 拒绝 root），root 取 `SUDO_USER`，root 无 `SUDO_USER` 在 macOS/其他平台给出明确错误并返回 1；不再静默装成 root |
| `installService` 写文件失败直接抛出、`managedBy=service` 已提前写入导致 `rao start` 失效 | `write()` 捕获错误置 `report.ok=false` 并返回 boolean，各分支（含 Windows UTF-16 写入）失败即停；`cmdServiceInstall` 改为在 `installService` 前写 `managedBy=service`（保证 installer 的 chown 覆盖到它）、失败时回滚为原值并归还目录属主 |
| macOS LaunchDaemon 下 `rao status/start/restart` 只查 `gui/<uid>` 失败 | `serviceControl` darwin node 先 `launchctl print` 探测 `gui/<uid>` 与 `system` 两域，再对所在域执行；非 root 操作系统域给出 `sudo rao …` 提示 |
| 重复安装 LaunchDaemon 时 `bootstrap` 报 EIO | darwin 三个安装分支 `bootstrap` 前先 `launchctl bootout <domain>/<label>`（未加载失败忽略） |
| 服务启动的 core PATH 最小，claude 后端/工具探测找不到 `claude` | `rda.mjs` 的 `which(name, env)` 使用 `env.PATH`/`env.PATHEXT` 优先；claude 后端与 recon 的 tools/agents 探测传 `this.env` |
| `rao run` 使用 `~/...` 上报 workspace 触发 `INVALID_MESSAGE` | 新增 `advertisedWorkspace(cfg, home)`（展开 `~`/规范化绝对路径），`CoreService.create` 与 `nodeCaps()` 两处 caps 都使用它；`cmdRun` 仅接受 `isAbsPath` 的值，否则省略让执行端用自己的默认 |
| `register_rejected` 审计无来源 IP | 两处写入加 `peer: conn.peer` |
| 管理页审计时间显示 UTC 原样 | Web `fmtAuditTime` 将可解析 ISO 时间转本地时区显示 |

相对补丁的增量修正：

- `CoreService.nodeCaps()`（`/api/join`/relink 路径）同样使用 `advertisedWorkspace`，
  补丁只改了构造时的第一处。
- 调整安装时序避免补丁里「bootstrap 后 root 重写 config 再 chown」的竞态；安装
  失败回滚 `managedBy` 并归还状态目录。
- `resolveServiceUser` 在 POSIX 上拒绝显式 `--account root`（与「节点服务绝不以
  root 运行」的注释一致；Windows 仍允许 `SYSTEM` 等任务账户）。
- Windows 分支检查 `write()` 返回值并捕获 UTF-16 重写错误。
- 测试跨平台：伪 `claude` sh 脚本在 win32 跳过；`core-cluster` 的 caps workspace
  断言改用 `normalizePath`（Windows 小写、macOS `/private` 真实路径）。

验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **287 个用例**（26 文件）
全绿，三个进程闸门全部 PASS，CSP 构建检查通过。补丁所述 macOS LaunchDaemon 真机
部署验证由补丁作者完成；本机无 macOS 设备，未独立复现。

### 19.9 Skill v2 重写与文档守卫（2026-12-20）

- `src/data/skills/cross-device-orchestrator/SKILL.md` 按 v2 重写：9 个 MCP 工具
  完整清单（补 `remote_dispatch_dag` / `remote_dag_status` / `remote_reports`）、
  v2 节点/角色术语（去掉 RDA/旧工具数/旧 `agent_claude` 字段）、`execution.executor`
  准入、标准流程、plan 示例与步骤类型/判据、`operationId` 幂等与错误码处理表、
  `remote_collect` 的 25 秒/`pending` 语义、DAG/报告 diff、诚实命名与安全红线
  （workspace 白名单明确不是沙箱）。
- `src/core/tools.ts` 导出 `MCP_TOOL_NAMES`；`tests/agents.test.ts` 新增契约测试：
  校验 `tools.ts` 的 `registerTool` 名称集合与 `MCP_TOOL_NAMES` 一致（9 个），
  SKILL.md 列出全部工具且包含 `operationId`/`OPERATION_ID_CONFLICT`/`pending`/
  `execution.executor`/`TARGET_NOT_EXECUTOR`/`AGENT_BACKEND_DENIED`/报告路径/
  DAG/报告工具/「不是沙箱」等关键约束，且不含旧 `RDA`、`6 个 MCP 工具` 文案。
- AGENTS.md 新增 §9：工具契约、幂等/等待/错误语义、节点模型、报告路径、执行模式
  或安全规则变化时同一提交必须更新 SKILL.md；SKILL.md 不重复 typed schema。
- 同步清理文档中的 Skill 指引：DESIGN-V2 §9.2 分工说明、TEST-POLICY 契约必测项、
  README 开发说明、DEPLOYMENT 升级后 `rao setup` 刷新 Skill、PRODUCT.md 标注
  v1 历史文档，并给 DESIGN.md / HANDOVER.md 加 v1 历史横幅指向当前 Skill 源文件。
- 验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **288 个用例**
  （26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

### 19.10 MCP 流水线初始化补丁（2026-12-21）

审查并合入补丁 `0004-mcp-pipelined-init.patch`（基线 `c5a16bb`）。确认问题：
stdio 桥 `forward()` 无顺序约束，宿主流水线写入 `initialize` +
`notifications/initialized` + `tools/list` 时后两条在 `Mcp-Session-Id` 未返回前
到达 core；core 对无 session 的 POST 无条件 `openSession()`，新 transport 在
SDK 里报 `Bad Request: Server not initialized` 并写 `mcp session error` 告警
（功能多数由宿主重试掩盖，属于日志噪音与协议错误）。

修复：

- `src/mcp/bridge.ts`：新增 `startChain`，在获得 session id 之前串行转发；
  `forward()` 包一层 gate，**等该行响应完全处理/写出后（或任何错误路径）才
  放行下一行**（比补丁的“收到响应头即放行”更严格：保证 initialize 响应与协商的
  协议版本先写出）；拿到 session 后恢复并发。
- `src/core/mcp.ts`：无 `mcp-session-id` 的 POST 先按 `LIMITS.httpBodyMax`
  读取/解析 JSON（413/400 沿用错误映射），仅当消息（或 batch 中某条）method 为
  `initialize` 才 `openSession()` 并把已解析 body 传给
  `transport.handleRequest(req, res, body)`；其他无 session POST 直接 400
  `Mcp-Session-Id header is required (initialize first)`，不新建 transport、
  不产生 `Server not initialized` 告警。
- `tests/core-mcp.test.ts` 新增 2 例：无 session 的 `tools/list` /
  `notifications/initialized` 返回 400 且无 session/告警；流水线写入三条消息后
  `initialize` 与 `tools/list` 都成功、返回 9 工具、无 `Server not initialized`。
- 未改 MCP 工具清单/语义，Skill 无需变更（AGENTS.md §9 判断通过）。

验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **290 个用例**
（26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

### 19.11 Agent 条目与桥重建补丁（2026-12-22）

审查并合入补丁 `0005-agent-entry-and-bridge-reinit.patch`（基线 `a5c2968`），
两个独立问题均确认存在：

1. **MCP 条目带宿主不认识的键**：`mcpEntry()` 写 `_note`/`_raoVersion`；ZCode 对
   `mcp.servers.*` 严格 schema 校验并丢弃整条 server（`config_mcp_server_invalid`），
   导致工具永远不出现。修复：`mcpEntry()` 只写 `type:"stdio"` + `command` +
   `args`；删除 `_note`/`_raoVersion`/`ENTRY_NOTE` 与 `RAO_VERSION` import；
   注入记录仍只在 `manifest.json`。已注入旧条目的机器需重新执行 `rao setup`。
2. **core 重启后 stdio 桥不重建 session**：桥持有旧 `Mcp-Session-Id`，core 重启
   后返回 404，桥原样把错误给宿主，宿主会话永久不可用。修复：`Bridge` 记录请求
   使用的旧 session id，收到 404 时 single-flight `reinitialize()`（不带旧 session
   头，解析新 `Mcp-Session-Id` 与 `protocolVersion`，并补发内部
   `notifications/initialized` 握手）后重试原请求一次；宿主再次 `initialize` 时
   先 `DELETE` 旧 core session 并清空 `protocol`；重建成功日志
   `[rao-mcp] core session expired; re-initialized` 写 stderr。

测试：`tests/agents.test.ts` 校验条目只含 `args/command/type` 且 `type:"stdio"`；
`tests/core-mcp.test.ts` 新增 2 例（模拟 core 重启后同一桥透明重建并返回 9 工具、
宿主同一会话再次 initialize 开新 session 且旧 session 关闭）。

验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **293 个用例**
（26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。MCP 工具契约未变，
Skill 无需更新（AGENTS.md §9）。

### 19.12 里程碑 v2.1.0（2026-12-22）

**版本：v2.1.0**（`src/version.ts`、`package.json`、`package-lock.json`、
README、DEPLOYMENT 一致；分支 `release/v2.1.0`，annotated tag `v2.1.0`）。
把 v2.0.0 之后的全部工作固定为一个可回归的里程碑，之后的较大改动从该 tag/
分支之外另行演进：

- v2.0.0 + P1–P3（core、server、onboarding、Web UI、三平台安装器、doctor）
- 评审修复：executor 内存保留/懒加载/热重配、server 授权/归属/审计轮询、
  NodeLink 行上限与关联 ID、Web 配置结构化与 Server 管理补全
- 补丁 0003：节点服务安装（sudo/SUDO_USER、属主、launchd 域/重装、环境快照
  which、workspace caps）、审计 peer/时间
- Skill v2 重写与 AGENTS.md §9 同步守卫、契约测试
- 补丁 0004：MCP 流水线 initialize（stdio 桥串行化 + core 无 session 非
  initialize POST 直接 400）
- 补丁 0005：ZCode 严格 MCP 条目（仅 `type/command/args`）+ core 重启后桥
  透明重建 session

验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **293 个用例**
（26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。macOS 未在本机
验证；GitHub CI 尚未实跑。

### 19.13 补丁 0006：Windows claude `.cmd` 启动（2026-12-24）

**问题**：Windows 上 npm 安装的 `claude` 是 `claude.cmd` shim，`which()` 返回
该路径；Node ≥18.20/20.12（CVE-2024-27980）禁止无 shell 直接 `spawn` `.cmd/.bat`，
抛 `EINVAL`，executor 的 `agent: "claude"` 在 Windows 上不可用。

**修复**（`src/runtime/rda.mjs`，版本号不变，仍为 v2.1.0 之后的补丁）：

- `nativeClaudeTarget(bin)`：当解析结果是 `.cmd/.bat` 时，检查同目录
  `node_modules/@anthropic-ai/claude-code/bin/claude.exe`，存在则改用它，避免
  经过 cmd.exe。
- `quoteWindowsArg(arg)`：按 MSVCRT 规则双引号包裹并转义引号/尾随反斜杠。
- Windows 候选表补 `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`
  （`this.env.APPDATA` 优先，退回 `process.env.APPDATA`/home）与
  `~/.local/bin/claude.exe`。
- 仍只能拿到 `.cmd/.bat`（无原生 exe）时，经 `ComSpec`/`cmd.exe`
  `/d /s /c "<命令>"` 且 `windowsVerbatimArguments: true` 启动；保留
  stdin=ignore、存在性检查、detached/进程树回收，POSIX 路径不变；参数表不含
  argv[0]（§4.7）。

**测试**（`tests/runtime_rda.test.ts`，3 例）：`nativeClaudeTarget` 解析原生 exe；
`quoteWindowsArg` 引号与尾随反斜杠转义；Windows-only 集成用例在假 `claude.cmd`
且无原生 exe 时走 cmd.exe 兜底并拿到 `cmd-fallback-ok`（非 win32 跳过）。
`this.env.APPDATA` 回退与集成用例为合入时补充，其余按补丁。

**接口影响**：MCP 工具契约、错误码、状态字段均未变，Skill 无需更新（AGENTS.md §9）。

验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **296 个用例**
（26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

### 19.14 补丁版本 v2.1.1（2026-12-24）

**版本：v2.1.1**（`src/version.ts`、`package.json`、`package-lock.json`、
README、DEPLOYMENT 一致；annotated tag `v2.1.1`）。内容为 v2.1.0 之后的补丁
0006（Windows `agent: "claude"` 的 `.cmd` shim 启动：优先原生 `claude.exe`，
否则经 `cmd.exe /d /s /c` + MSVCRT 引号转义兜底，见 §19.13）与对应文档记录。
接口无变化（MCP 工具与 Skill 未变），验证基线同 §19.13：Windows 与 Linux 均为
**296 个用例**（26 文件）+ 三个进程闸门全部 PASS。

---

## 20. 验收测试清单

自动化（无外部网络，三平台矩阵）：

1. **bundle 与注册**：格式错误、过期、已用、nodeId 不符、公钥不符（第二条握手消息解不开），各自返回稳定错误码；token 不出现在 `register` 的明文部分；v1 节点的 `noise-ik-v1` 注册返回 `LINK_VERSION_UNSUPPORTED` 并入审计。
2. **确认后替换**：重放 ik1 帧时旧连接不被替换；新连接不发 `confirm` 则 5 秒后销毁。
3. **撤销**：在线时撤销则立即断链；重连返回 `NODE_REVOKED`。
4. **越权**：非目标节点注入事件被拒；同 goalId 异发起方返回 `GOAL_CONFLICT`；无 `admin` 角色发管理帧返回 `ROLE_DENIED` 并入审计；`local-admin` 只接受回环来源且 token 正确的连接；`bundles.create` 同一 `adminReqId` 重试只签发一张。
5. **输入上限**：超长行返回 `FRAME_TOO_LARGE`，三种形态都要有：整行一次到达、整行与换行符同段到达、始终没有换行符的输入；未认证连接 10 秒后销毁，已认证链路静置超过这个时间仍在线；超过连接数上限的新连接被拒。
6. **本地面**：无 token、错 token、非回环 Host、非法 Origin 均被拒；MCP token 调不了配置接口。
7. **MCP**：两个客户端并发，一方断开后另一方仍能取结果；`remote_collect` 在 25 秒内返回 `pending`。
8. **执行策略**：六步校验各自命中对应错误码；符号链接逃逸、`/work-evil` 前缀、Windows 大小写与 junction、macOS `/tmp` 到 `/private/tmp` 都有用例；workspace 不存在被拒。
9. **进程树回收**：带孙进程的步骤超时后整棵树退出，goal 进入终态；cancel 与 abort 同样；步骤进程先退出、后台进程仍占着管道时，结果在 1 秒宽限后结算。Windows 用例必须在 win32 上运行，POSIX 用例必须在 macOS 或 Linux 上运行（P0 在 Windows 与 Linux 上各跑过一遍，macOS 仍欠着）。
10. **台账重建与去重**：server 重启后发起端用 `route-attach` 恢复进行中的 goal；非归属方的 attach 被拒；同一 goalId 重发不会在执行端重复执行。
11. **重启恢复**：发起端 core 重启后进行中的 goal 恢复；执行端重启后发起端得到 `EXECUTOR_RESTARTED`。
12. **状态清理**：各对象到达上限或 TTL 后被淘汰，磁盘记录不受影响。
13. **单实例**：并发启动两个 core，只有一个监听，另一个打印已有端口后退出；端口被非 rao 进程占用时报错。
14. **心跳**：对端不回 pong 时 45 秒内判死并重连；发送计数到 2^31 前主动重连。
15. **迁移**：构造 v1.1.8 的状态目录，`rao migrate` 后新结构就位、私钥一致、server 密钥在位；重复运行结果不变。
16. **安装器**：三平台生成的单元文件、plist、任务 XML 有快照用例，不实际注册。

真机与手工：

17. **macOS**：按 §13.3 选定的形态安装，关闭全部 SSH 会话后连同一网段的 server，持续 10 分钟零断链。
18. **Linux**：systemd 用户单元加 linger，注销登录后持续在线。
19. **Windows**：登录时任务，无控制台窗口；拔电源、切网络、睡眠唤醒后链路自动恢复。
20. **三平台**：`rao restart` 期间进行中的 goal 不丢；`End Task` 或 `kill -9` 之后重启恢复生效。
21. **独立 server**：从零 `rao server init`，管理员机器 `rao join`，经本地 UI 签发 bundle，节点接入，再撤销，全程只在浏览器里操作加两条命令。

---

## 21. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| LaunchDaemon（`UserName`）过不了本地网络隐私检查 | macOS executor 的默认形态不成立 | V0-1 先做；退路是 LaunchAgent 加已实测的放行名单 |
| Windows 任务计划的窗口或账户行为不如预期 | 安装器返工 | V0-2、V0-5 先做；退路是非交互登录类型 |
| 三平台齐备拖慢节奏 | v2.0 延期 | P1 起就有 CI 矩阵；安装器集中在 P3，此前三平台的前台形态先可用 |
| `GoalEngine` 以 import 方式留在 JS | 两份协议定义继续存在 | 有意为之：v2.0 不碰引擎内部，v2.1 再合并 |
| 一次性删除 SSH 影响现有用户 | 升级即不可用 | 迁移工具、明确的升级说明、P0 先行补丁；Windows 同批支持 |
| v1 到 v2 是硬切换 | 升级窗口内全部节点离线，进行中的 goal 不保留 | 选维护窗口，按 §18 的四步执行；审计里能看到漏升的节点 |
| 管理员机器丢失 | 无法远程管理 | 机上 `rao server admin-reset`；可以登记多台 admin 节点 |
| server 密钥丢失 | 全员重新接入 | 备份清单（§14.4）；带内轮换排 v2.1 |
| 多个节点在同一个 NAT 后 | 单 IP 限制误伤 | 默认 32，可配 |

---

## 22. 默认参数（已确认）

初版的待确认项都已定下，没有遗留。

| 项 | 取值 | 决策 |
|---|---|---|
| 前端栈 | Vite + Preact | D17 |
| 配置格式 | JSON | D20 |
| 官方 Docker 镜像 | 不提供 | D21 |
| `remote_collect` 默认等待 | 25 秒，V0-3 校准后可调 | D22 |
| bundle TTL | 24 小时，单次，绑定 nodeId | D22 |
| 执行策略默认值 | 全部保守（§11.5） | D22 |
| Node 版本 | `engines` 为 `>=20.19.0` | D22 |

---

## 附录 A：核实记录

| 结论 | 依据 | 状态 |
|---|---|---|
| §1 两张表里的代码位置 | 对照 v1.1.8 源码 | 已核实 |
| TN3179：launchd 启动的 daemon 自动放行，launchd agent 不适用 | Apple 文档原文 | 已核实 |
| ZCode 与 Claude Code 支持 HTTP MCP（`type`、`url`、`headers`） | ZCode 随附的配置指南、Claude Code 文档 | 已核实 |
| SDK 1.32.2 自带 Streamable HTTP 传输 | 已安装的依赖 | 已核实 |
| Windows 上 `child.kill` 留下孙进程且 `close` 不触发；`taskkill /T /F` 可以回收 | 本机实验 | 已核实 |
| `LIMITS.frameMax` 没有任何地方强制 | 全仓检索 | 已核实 |
| relay 的 join 行早有 4096 字节上限，缺的只是整行检查 | 源码 + P0 用例 | 已核实 |
| P0 的进程树回收在真实引擎里生效（超时、cancel、abort、后台进程占管道） | `tests/runtime_rda.test.ts` 在 win32 与 Ubuntu 20.04 上通过；Linux 真机 T4 | 已核实，Windows 与 Linux；macOS 未验证 |
| `write()` 后立刻 `destroy()` 会丢最后一帧 | 按关闭时带未读数据则发 RST 的 TCP 语义推断 | 未实测；修法（`end()` 加兜底）无害，已采用 |
| `goal_snapshot` 很容易超过 64 KB | 按事件结构估算（每个 `step_result` 带 400 字符的 stdout / stderr 尾部，再乘 base64 的 1.37 倍） | 估算，未实测；已按 1 MiB 实现 |
| Windows 上以引号开头的步骤命令失败 | 本机复现 | 已核实，未修，排进 P2 |
| 本机 TCP 保留端口段是 50000–50059，9700–9731 空闲 | `netsh` | 已核实，仅限本机 |
| LaunchDaemon（`UserName`）能否通过本地网络隐私检查 | — | 待实测，V0-1 |
| LaunchDaemon 下的 PATH 与受保护目录 | 按 macOS 的一般行为 | 待实测，V0-1 |
| 任务计划的默认上限、电池设置、`conhost --headless`、普通用户创建登录时任务 | 按任务计划文档 | 待实测，V0-2 |
| POSIX 组合命令超时后的孤儿进程 | 按 Node 语义推断；P0 用例与真机 T4 | Linux 已核实（V0-4）；macOS 待实测 |
| 宿主是否接受非 TLS 的回环 MCP 地址及其超时 | — | 待实测，V0-3 |
| Windows 无头账户下的 profile 访问 | — | 待实测，V0-5 |
