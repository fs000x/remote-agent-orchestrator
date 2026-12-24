# TEST-POLICY — rao 测试政策

（P3 borrow：借鉴 ds-harness-remote 的测试规范文档，结合 rao 真机字段教训。
v2.0.0 起按 `docs/DESIGN-V2.md` §17.2 修订。）

## 分层

| 层 | 位置 | 网络 | 覆盖 |
|---|---|---|---|
| L1 单元 | `tests/protocol` / `tests/ledger` / `tests/policy` / `tests/core-foundation` / `tests/migrate` / `tests/doctor` / `tests/installers` / `tests/server-cli-config` / `tests/agents` | 无 | schema、账本、执行策略与路径规范化、配置/凭据/日志、迁移、doctor 平台检查分支、三平台安装器产物（不注册系统服务）、server CLI 配置路径、Agent 注入与 Skill/MCP 工具契约同步 |
| L2 编排 | `tests/orchestrator` / `tests/core-recovery` | Fake 传输 | 生命周期、粘性终态、预算、槽位、DAG、报告、派发即落盘、恢复、清理、drain |
| L3 引擎与执行端 | `tests/runtime_rda` / `tests/executor` / `tests/shell-invocation` | 无 | rda.mjs 引擎（含 Windows claude `.cmd` 解析 / cmd.exe 兜底）、进程树回收、core 内 executor（策略拒绝、去重、attach、注入、EXECUTOR_RESTARTED）、shell 调用 |
| L4 传输与链路 | `tests/server-v2` / `tests/core-cluster` / `tests/crypto-noise` / `tests/relay` | 仅 127.0.0.1 | rao-link/2 注册/确认/替换/撤销/bundle 拒绝路径、管理帧与 local-admin、路由与台账重建、双 core 端到端、盲转发 |
| L5 本地面 | `tests/core-http` / `tests/core-mcp` / `tests/jsonfile-rename` / `tests/esm-guard` / `web/src/app.test.tsx` | 仅回环 / jsdom | 本地 API + SSE + Host/Origin 守卫、`/api/join` 与 `/api/remote/*`、静态 UI/CSP 托管、MCP over HTTP（每会话、双客户端、断开续取）、stdio 桥、原子写重试、静态门禁、Web UI 组件（token 门、页面渲染、表单） |
| L6 进程闸门 | `scripts/core-verify.mjs` / `scripts/cli-verify.mjs` / `scripts/cluster-verify.mjs` | 仅回环 + 本机多进程 | 真实 core 进程（单实例、鉴权、MCP、桥、drain）；CLI 生命周期、token、自动拉起、版本握手；集群（init/bundle/join/run/重启恢复/revoke/audit） |
| L6 手工清单 | `docs/DESIGN-V2.md` §20 手工项 | 真实环境 | 三平台安装器与持续在线、独立 server 浏览器全流程、三平台 `rao restart`/`End Task` 恢复 |

规则：

- **L1–L5 不得访问外部网络或真实设备**；一切走 fake 或 127.0.0.1。
- L6 进程闸门进三平台 CI（`.github/workflows/ci.yml`），**不需要真实设备**；
  手工清单在发布前于真实环境执行。
- **测试不得触发 core 的自动拉起**。需要 core 的用例显式启动、结束时 drain 停止，
  并在 `afterAll` 断言没有残留进程；自动拉起的 core 会在用例结束后继续运行，占着
  9730/9731，并占着日志句柄（Windows ENOTEMPTY 的来源）。

## 必测语义（改动即必须带测试）

1. 终端状态粘性（迟到 RESULT 不覆盖裁决）。
2. 预算/超时 fail-closed（先裁决后强杀）。
3. operationId 幂等（同 key 同参=同回执；异参=`OPERATION_ID_CONFLICT`；并发=单飞；
   回执持久化并在 TTL / 上限后过期；重启后同 key 同回执）。
4. 重启恢复：派发即落盘；`running` 先于发送落盘；`recover()` 只 attach 不重发；
   恢复预算按时间；`queued` 直接失败；未知 goal（`GoalNotFound`）立即失败；
   执行端重启后的记录合成 `failed` + `EXECUTOR_RESTARTED`。
5. 并发槽位：全局 + 每设备上限；内存历史有界（终态 500 条 / 1 小时，磁盘兜底）。
6. 注入回执语义（delivered/pending/dropped/timeout）。
7. Noise_IK：prologue 绑定 nodeId、身份绑定 fail-closed、握手重放拒绝、帧计数器、
   篡改断链；首次登记例外只凭加密载荷里的 bundle token；v1 节点
   `LINK_VERSION_UNSUPPORTED` 并入审计。
8. bundle：格式错误、过期、已用、未知、nodeId 不符各自稳定错误码；token 不以
   明文出现在注册或存储里；撤销后重连 `NODE_REVOKED`，新 bundle 重新登记。
9. **确认后替换**：新连接发 `confirm` 才回 `ready` 并替换旧连接；未确认连接 5 秒
   后销毁；被替换的一侧进入冲突状态 10 分钟不重连。
10. 盲转发：join 后字节原样转发（中继永不解析载荷）。
11. 管理帧：非 `admin` 角色 `ROLE_DENIED` 并入审计；`local-admin` 只接受回环 +
    本机令牌；`bundles.create` 同一 `adminReqId` 只签发一张。
12. 台账：只对该 goal 的执行端路由回去；goalId 属于唯一「发起方 → 目标」
    （`GOAL_CONFLICT`）；`route-goal` 等 `goal_accepted/goal_rejected`（3 秒超时
    视为已入队）；台账丢失后 `route-attach` 凭 `attached.initiatorId` 重建，
    不符者拒绝。
13. 执行策略六步：initiator、agent/claudeAutoApprove、ensureWorkspace、workspace
    存在且在白名单、ensureWorkspace.path、步骤路径字段；`/work-evil` 前缀、符号
    链接逃逸、`..`、`~`、Windows 大小写（win32 用例）、macOS `/private` 各有用例。
14. 监听卫生：未注册连接 10 秒超时、未确认 5 秒超时，**已注册链路永不空闲超时**；
    行长度上限对「未结束的部分」和「整行与换行符同段到达」都生效；连接数上限；
    server 心跳（30 秒 ping / 90 秒无 pong 判离线）。
15. 本地面：无 token / 错 token（MCP token 调本地 API）/ 非回环 Host / 非法 Origin
    均被拒；SSE 序号与 `afterSeq` 续传；`CORE_DRAINING` 拒绝新单。
16. MCP：两个客户端并发，一方断开后另一方仍能取结果；`remote_collect` 在 25 秒
    内返回 `pending`；stdio 桥读泵死亡 `exit(3)`；流水线写入 `initialize` +
    `notifications/initialized` + `tools/list` 按序全部成功且无 `Server not
    initialized` 告警；无 session 的非 `initialize` POST 返回 400 且不创建
    transport/不记 session opened；core 会话丢失（重启）后桥透明重新 initialize
    并重试一次；宿主再次 initialize 会替换旧 core session；版本偏斜读告警、写拒绝。
17. 链路存活与进程回收：注册即 ping、无 pong 重拨、安静链路不断；超时 / cancel /
    abort 回收整棵进程树；发送计数到上限前主动重连。
18. 迁移：v1.1.x 状态目录 → v2 结构（node-key、registry-noise、nodes-noise、
    master-token/nodes/daemon 丢弃、goals 只搬终态、runs 导入），重复运行结果不变；
    `--devices` 只列出并提示删除，不修改文件。
19. Web UI 与静态托管：`GET /` 带 CSP 且免 token，`/assets/*` 可取，路径穿越被拒；
    UI token 从 `#token=` 进 sessionStorage 并清理地址栏；`npm run build` 过
    `scripts/check-web.mjs`（无内联脚本/事件属性、资产存在）；`/api/remote/bundles.create`
    的一次性 bundle 不被脱敏，而日志与其它响应仍脱敏；配置页结构化保存
    （含 env null 删除补丁、非法 JSON 拒绝）、Server 管理概览/签发/台账/审计、
    接入流程与跳转均有组件测试。
20. 安装器与 doctor：三平台 unit/plist/XML 产物快照、`--dry-run` 与注入 `exec`
    不触碰系统；doctor 覆盖通用与 Linux/macOS/Windows 分支（POSIX 凭据权限只在
    非 win32 宿主实测）。
21. 内存保留与懒加载：executor 终态按条数/TTL 驱逐后 attach/status/重复 goal
    仍从磁盘工作；`recover()` 不把终态记录装入内存；`reconfigure` 可热换策略；
    server `list-nodes` 仅 initiate/admin，execute-only 被拒并入审计；非目标
    节点的 `error` 帧不能打断 pending attach；`adminReqDedupe` 会过期清理。
22. 审计与归属：只读 admin op 成功不写审计、变更型写审计、失败/拒绝写审计；
    `dashboard` 聚合返回 overview/nodes/bundles/goals/audit；`AuditLog.tail`
    从尾部跨块读取（含无尾换行文件）；executor 的 `status`/`attach`/`inject`/
    重复 goal 必须匹配 `initiatorId`；配置页空 initiators 按 `*`、`none` 按 `[]`。
23. Skill 与 MCP 契约同步：`tests/agents.test.ts` 校验 `src/core/tools.ts` 的
    `registerTool` 名称集合与 `MCP_TOOL_NAMES` 一致，SKILL.md 列出全部 9 个工具并
    包含 `operationId`/`OPERATION_ID_CONFLICT`/`pending`/`execution.executor`/
    `TARGET_NOT_EXECUTOR`/`AGENT_BACKEND_DENIED`/报告路径/`remote_reports`/
    `remote_dispatch_dag`/「不是沙箱」等关键约束，且不含旧 `RDA` / `6 个 MCP 工具`
    文案；修改工具或语义必须同步 SKILL.md（AGENTS.md §9）。

24. Windows claude 启动：`nativeClaudeTarget` 把 npm `.cmd` shim 映射到同包
    `bin/claude.exe`（存在时优先）；`quoteWindowsArg` 按 MSVCRT 规则转义引号与
    尾随反斜杠；无原生 exe 时 Windows-only 集成用例以假 `claude.cmd` 验证经
    `cmd.exe /d /s /c` 兜底能跑出 result；POSIX 路径不变。

## 环境卫生（Windows 教训）

- 所有状态目录走 `RAO_STATE_DIR`/HOME 重定向到 `mkdtemp`；用例结束恢复环境。
  护栏：`tests/setup/sandbox-home.ts`（vitest `setupFiles`）为每个测试文件
  设独立临时 HOME 并清掉继承的 `RAO_STATE_DIR`；文件结束时沙箱里出现
  `.rao` 即判失败——漏设 `RAO_STATE_DIR` 的用例在 CI 直接暴露，不会写进
  开发机真实 `~/.rao`，也不会因读到本机状态而误报。
- `rm(recursive)` 统一带 `maxRetries/retryDelay`（异步落盘竞态 ENOTEMPTY）；
  `rename` 覆盖已有文件用 `writeFileAtomic` / `writeFileAtomicSync` 的重试。
- 跨平台命令用 `node -e "..."` 而非 shell 特有语法（cmd.exe 没有 `sleep`）；
  `echo` 语义差异用 `stdoutContains` 精确断言。Windows 上步骤命令以引号开头
  已有引擎修复与用例（`tests/shell-invocation.test.ts`）。
- 子进程 stdin 注入的定时器必须在 close 时清理，避免 unhandled error。
- readline 包装 socket 时必须挂 `rl.on("error")`。
- 要让对方读到的最后一帧不能 `write()` 后立刻 `destroy()`：用 `end()`（先
  `pause()`）加兜底定时 `destroy()`。
- 时序敏感的用例用「轮询到条件」而不是固定 `sleep` 后断言，并在断言消息里
  写明等的是什么。
- 平台专属用例（win32 大小写、POSIX 进程组）在对方平台显式跳过并注明原因；
  CI 在三个平台上各跑一遍全量用例。POSIX 权限相关内容（如 doctor 的 0600 检查）
  的测试夹具在 POSIX 宿主上显式 chmod 0600，不能依赖 Windows 上的宽松行为。
- Web 组件测试跑 jsdom，不访问网络；安装器/doctor 测试用注入的 `exec` 与
  `--dry-run`，不注册或改动真实服务；静态构建检查随 `npm run build` 执行。

## 当前基线

- 单元/集成：**296 个用例**（`npx vitest run` 全绿；26 文件，含 web 组件 10、
  installers 24、doctor 10、audit 1、agents 11、server-cli-config 1），Windows 与
  Linux（Ubuntu 20.04，Node 20.20.2）都跑过全量；macOS 由 CI 矩阵覆盖（尚未在
  GitHub 上运行过）。
- 进程闸门（不需要真机）：`core-verify.mjs`（32 项）、`cli-verify.mjs`（20 项）、
  `cluster-verify.mjs`（17 项）在 Windows 与 Linux 上通过。
- 真机记录：v1.1.9 的 L6（SSH）在 Linux 设备 `diablo-100` 上通过；v2.0.0 在
  Linux 上验证了 systemd 用户单元 + linger、Windows 上验证了任务计划生命周期，
  浏览器全流程在 Chromium 内核中走通，详见 DESIGN-V2 §19.4–§19.5。macOS 未验证。
