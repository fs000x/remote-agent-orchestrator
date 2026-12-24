# AGENTS.md — rao 仓库不变量（agents & contributors 必读）

本文件规定本仓库的**工程不变量**。任何 Agent 或人在修改本仓库时必须遵守；
违反不变量的 PR 一律打回。（借鉴 ds-harness-remote 的 normative discipline，
结合 rao 自身的字段教训。）

> v2.0.0 起本文件按 `docs/DESIGN-V2.md` §17.1 修订：无密码模型、rao server、
> rao-link/2、bundle 与三角色位。P0 作为 v1.1.9 发布时未动本文件，其各项在
> 现行不变量下仍然成立（见 §4）。

## 1. 版本与发布

- **版本唯一来源**：`src/version.ts` 的 `RAO_VERSION`。禁止在任何其他文件
  硬编码版本号（README 引用除外，且必须与之一致）。
- 发布流程：改版本 → 三平台 CI 矩阵全绿（`.github/workflows/ci.yml`：ubuntu /
  windows / macos 上的全量用例 + 进程闸门）→ `scripts/cluster-verify.mjs` 通过
  → 按 DESIGN-V2 §20 的手工清单在真实环境验证 → 打 tag（`vX.Y.Z`）→ 推送。

## 2. 运行时与 wire 协议

- `src/runtime/*.mjs`（`rda.mjs` / `protocol.mjs` / `noise.mjs`）由 core **直接
  import**，不再是部署到远端的运行时：**零依赖**、不 import `src/runtime` 之外的
  任何东西（`node:` 与 `./` 除外）。`tsconfig.json` 排除该目录，`scripts/copy-runtime.mjs`
  原样拷贝进 `dist/runtime/`（保留）。
- `provision.RDA_FILES` 与 daemon 的 `computeCodeHash()` 随 SSH 传输一起删除
  （v2.0.0）。
- **wire 版本**：goal 与事件协议仍是 `PROTOCOL_VERSION = "rao/1"`；节点链路单独
  编号为 `LINK_VERSION = 2`（`rao-link/2`）。两个常量同在 `src/protocol.ts`；
  任一发生破坏性变更都必须升主版本。server 拒绝 v1 节点（`LINK_VERSION_UNSUPPORTED`）。

## 3. 凭据模型（无密码）

- **没有任何密码**：登录、cookie、CSRF、口令哈希都不存在。每一项访问都对应
  「持有一把密钥或一个 token 文件」。
- 设备认证只走节点身份密钥（Noise_IK）与一次性 join bundle；**绝不安装 SSH
  公钥**（SSH 传输已移除）。无环境变量凭据。
- server 只存 bundle token 的 `sha256`，不落明文；token 只出现在加密的注册载荷
  里。server 不持有任何节点的私钥与任何密码。
- 凭据文件（`core/credentials.json`、`server-key.json`、`local-admin.token`）
  POSIX 上 0600；Windows 上没有该语义，等价物是位于用户 profile 内或由安装器
  收紧 ACL。日志与 API 响应一律脱敏（bearer、join bundle、注册的密钥）；唯一
  例外是回环本地面 `/api/remote/bundles.create` 的一次性签发响应（DESIGN-V2
  §6.5：bundle 文本只在这一刻交给管理员 UI，仍不落日志也不落盘）。
- **任何含密钥或 token 的文件不得进仓库**（`config/devices.json` 已不存在；
  `.gitignore` 覆盖 `config/`、`.rao/` 等）。测试一律使用临时目录
  （`RAO_STATE_DIR` / HOME 重定向）。

## 4. 网络层与进程语义（不许回退的字段教训）

1. **终端状态粘性**：首个终态裁决生效；迟到的 RESULT 事件不得覆盖
   （orchestrator `setState` + `applyEvent`）。
2. **先裁决后强杀**：orchestrator 侧超时/预算先 `setState` 再 force-cancel。
3. **所有子进程 stdin=DEVNULL**（`stdio: ["ignore", ...]`）——继承 stdin 会挂住
   子进程（git clone 等）；shell 步骤与 `claude` 后端都适用。
4. **NodeLink 禁止空闲超时**：适用于全部节点类型，`connect({timeout})` 安装的是
   空闲超时，安静阶段（wait_file）会杀死链路。用一次性 connect guard，连接后
   `setNoDelay`。心跳判死（15 秒 ping、45 秒无 pong 重拨）是应用层的活性检测，
   不属于被禁止的空闲超时。server 侧同理：未确认连接 5 秒超时，已确认链路不设
   空闲超时。
5. **queue_steps 重算用 `!=` 而非 `<`**（steer `run:` 指令追加的步骤数判断）。
6. **stdio 桥的读泵死亡必须 `exit(3)`**（`rao mcp`）：让 MCP 宿主看到 EOF，
   而不是继续等一个永远不会回答的进程。
7. **claude 参数表不含 argv[0]**：`spawn(claudeBin, args)` 的 args 不得再含
   二进制路径（否则 CLI 把它当 prompt）。
8. **步骤终止回收整棵进程树**：Windows `taskkill /T /F`，POSIX 以 `detached`
   起独立进程组后 `kill(-pid)`；`exit` 加 1 秒宽限，不等 `close`。cancel 与
   超时同样适用。
9. **新连接未经确认不得替换旧连接**（`confirm` 帧后才发 `ready` 并替换旧连接）；
   被替换的一侧 10 分钟内不再重连（`CONNECTION_REPLACED`）。数据帧发送计数到
   2^31 前必须主动重连（Noise nonce 只有 32 位）。
10. **最后一帧不得 `write()` 后立刻 `destroy()`**：先 `pause()`，`write()`，
    `end()`，再用兜底定时器 `destroy()`。
11. **按行读取的长度上限对「未结束的部分」和「已结束的整行」各查一次**（整行
    与换行符同段到达时不存在「未结束的部分」可查）。
12. **管理类命令只接受回环来源加管理令牌/本机管理令牌**；注册/bundle token
    不是管理凭据。管理帧只有 `admin` 角色或本机 `local-admin` 连接可发。
13. **Windows 不得直接 `spawn` `.cmd/.bat`**（Node CVE-2024-27980 起 EINVAL）：
    `agent: "claude"` 优先解析 npm 包旁的原生 `claude.exe`；只能拿到 `.cmd/.bat`
    时经 `cmd.exe /d /s /c` + `windowsVerbatimArguments` 并做 MSVCRT 引号转义。

## 5. 幂等与错误码（P1 borrow，normative）

- **变更型 MCP 工具（remote_dispatch / remote_steer / remote_cancel /
  remote_dispatch_dag）与本地 API 的同类操作必须要求 `operationId`**，经
  `globalLedger`（持久化到 `state/ledger.json`）去重：同 key 同参数 → 同回执；
  同 key 异参数 → `OPERATION_ID_CONFLICT` 拒绝。回执随 core 重启保留，TTL
  （24 小时）过期后丢失；**unknown 回执仍然不构成未执行的证明**。
- 管理操作里只有 `bundles.create` 不幂等，按 `adminReqId` 10 分钟内去重。
- 重启恢复**只做 attach，绝不重发 goal**。
- `retryable=true` 只代表"稍后重试可能成功"，**绝不自动重放非幂等变更**。
- 稳定错误码（`src/protocol.ts` `ErrorCode`）不许改名；新错误必须入表。

## 6. 命名（v2 冻结，不得另造）

- **服务端**：`rao server`（`rao-server` 为等价入口，`rao registry` 为 v1.1 别名），
  独立部署，对外只监听 9700（裸 TCP 上的 Noise 链路；可配），状态在数据目录
  （`~/.rao/server` 或 `/var/lib/rao` 等）。职责：注册 / 路由 / 授权 / goal 台账 /
  bundle 签发与撤销 / 拒绝名单 / 审计 / 管理帧。明文可见但不持久化 goal 正文；
  不持有任何节点的私钥与任何密码。
- **角色位**（三档，正交授予、无隐含，只能由管理员经 bundle 授予）：
  `execute`（可被控制）/ `initiate`（可派发）/ `admin`（管理 server）。
- **节点**：任何拨入 server 的机器（含人的本机），形态 `rao core`：每台机器一个
  进程，持有一份节点身份与一条链路；`execute` 角色由 core 内 executor 执行 goal，
  `initiate` 角色由 core 内编排器派发 goal。禁止使用"协调者/controller/主设备"
  等旧称。

## 7. 安全边界

- **盲转发**（`src/relay/server.ts`）：只解析 join 行，其后字节原样转发；
  中继永远不解密、不缓存载荷。
- **Noise_IK**（`src/runtime/noise.mjs`）：prologue 绑定 nodeId
  （`rao-node-link|v2|<nodeId>`）；initiator 静态身份必须与登记公钥一致——唯一
  例外是首次登记，信任来自加密载荷里的 bundle token；重放（ephemeral 已见过）
  或篡改即断链（fail-closed）。未确认的连接 5 秒后销毁。
- **join bundle**（`rao-join://`）：一次性、32 字节随机 token（server 只存
  sha256）、默认 24 小时 TTL、绑定 nodeId 与角色位；公钥 pin 由 bundle 带外
  传递。撤销后该身份不可再注册（`NODE_REVOKED`）；密钥丢失或节点被撤销后只能
  凭新 bundle 重新登记，不存在"受限设备复活"。
- **本地面只能绑回环**（本地 API 9730 / MCP 9731，均 `127.0.0.1` 与 `::1`），
  要 token（本地 API token 与 MCP token 是两个值）；Host 必须是回环名，Origin
  必须是本地 UI 或其缺席，`Sec-Fetch-Site: cross-site` 拒绝。server 对外只监听
  9700。
- **9730 与 9731 不得漂移**（MCP 客户端配置写死 `127.0.0.1:9731/mcp`；端口即
  单实例互斥量；实际端口写入 `core/runtime.json`）。
- **workspace 白名单不得在文档、UI、skill 中称为沙箱或隔离**：它只是防误派发
  的守卫；步骤路径校验以 realpath + `path.relative` 判定，不用字符串前缀。
- **本地 UI** 由 core 在回环 `localPort` 上托管 `dist/web/`，CSP 为
  `default-src 'self'; frame-ancestors 'none'`；构建必须经 `scripts/check-web.mjs`
  检查（无内联脚本/事件属性，产物存在）。`rao ui` 经 URL fragment 传 token。

## 8. 测试纪律

见 [docs/TEST-POLICY.md](docs/TEST-POLICY.md)。要点：

- 改动 wire/引擎/orchestrator 语义 → 必须带新测试。
- 测试不得访问真实设备/外部网络（真机验证是独立脚本）。
- 测试不得污染真实 `~/.rao`（`RAO_STATE_DIR` 必须指向临时目录）。
- **测试不得触发 core 的自动拉起**。需要 core 的用例显式启动、结束时 drain 停止
  并断言没有残留进程；自动拉起的 core 会在用例结束后继续运行，占着 9730/9731。
- Windows 上 `rm(recursive)` 与 `rename` 可能 ENOTEMPTY/EPERM（异步落盘竞态、
  杀毒/索引器持有目标）——统一带 `maxRetries`/`retryDelay` 或同步重试。

## 9. Skill 与 MCP 工具契约同步

- 能力与 typed schema 的**唯一来源**是 `src/core/tools.ts` 的 9 个 MCP 工具（MCP
  自动工具发现把 schema 交给宿主）；`src/data/skills/cross-device-orchestrator/SKILL.md`
  是随 `rao setup` 注入的工作流 / 计划质量 / 幂等与错误处理 / 安全手册。两者都随
  产品发布，不是可选的附属文件。
- 修改以下任一项时，**同一提交必须同步更新 SKILL.md**，并让
  `tests/agents.test.ts` 的技能契约测试通过：
  - MCP 工具名、数量、输入/输出字段或调用约束；
  - `operationId` 幂等、`remote_collect` 超时 / `pending`、错误码与 `retryable` 语义；
  - 节点/设备模型（`devices_list` 字段、`execution.executor`/`initiate` 角色）、
    命名（禁止旧称 RDA/controller/coordinator）；
  - 报告路径、DAG 策略、builtin/claude 执行模式或安全红线。
- SKILL.md 不重复 typed schema 与参数表；只写工作流、plan 示例与质量规则、幂等/
  重试、DAG/报告、诚实命名与安全边界。workspace 白名单不得称为沙箱或隔离。
  新增/改名工具时同时更新 `MCP_TOOL_NAMES`、`src/core/tools.ts` 注册、SKILL.md
  与测试；`rao setup` 会按文件内容差异重新注入 Skill。
