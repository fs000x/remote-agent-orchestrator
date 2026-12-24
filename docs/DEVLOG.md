# RAO 开发日志（DEVLOG）

按时间倒序记录开发过程、关键决策与踩坑。交接视角的汇总见 HANDOVER.md。

## 2026-11-20

### 真机集成全绿（38→39 tests）
- 新增 MCP stdio 集成测试：官方 client 拉起 server，6 工具全链路（含真机 goal）。
- 修复 server.py `sys.path` 指向包内导致 `import rao` 失败（server 起不来）。
- MCP server 已注册到用户级配置 `~/.zcode/cli/config.json`（合并写入，保留原 plugins 段）。
- Skill `cross-device-orchestrator` 部署到 `~/.zcode/skills/`，ZCode 已发现。
- 验证配置解析与 cwd 无关（ZCode 以自身 cwd 拉起进程）。

### 真机联调三连修（关键踩坑记录）
1. **goal 双重编码**：Orchestrator 先 `json.dumps` 成串，SshGoalChannel.write_line 又
   dumps 一次 → 远端 `json.loads` 得到 str → RDA 报 `RAO_GOAL_INVALID`。
   修复：transport 接收 goal **对象**，编码只在 write_line 一处。
2. **exit_code 属性/方法冲突**：GoalChannel 子类用实例属性 `self.exit_code` 遮蔽了
   `exit_code()` 方法，pump 收尾时 `'int' object is not callable`。
   修复：pump 用 `getattr` + callable 判断双兼容。
3. **终态竞态（T7）**：编排器判超时→cancel，RDA 的 result(cancelled) 事件随后到达
   并覆盖终态。重构为：**终态粘滞**（先定终态再 force-cancel；RESULT 事件在终态后
   忽略；finalize 按 state 合成 result）。单测 test_per_device_limit、cancel 竞态
   一并借此修复（FakeTransport 补充 cancel 注入语义）。
4. RDA 本地测试抓到：subprocess 输出是 bytes 直接进 JSON 事件 → 序列化崩溃；
   单引号在 cmd.exe 是字面字符导致回退命令失败（测试自身问题，改双引号）。

### 里程碑
- `0040915` feat: RAO v1 core（协议/传输/RDA/编排/MCP + 21 单测）
- `a22c0fc` fix: 真机集成全绿（T1-T10）
- `256d34d` feat: MCP 层集成测试

## 2026-11-19

### 环境与决策
- 本地：Python 3.13.2（VeighNa 发行版）+ pip。为避免污染用户环境：
  mcp<2（FastMCP API）+ paramiko 装进**项目专属 venv**；user-site 里 mcp/h11 已卸载
  （注：用户主环境 h11 0.14 与 httpcore2 的冲突**预先存在**，与本项目无关）。
- 远端测试设备（Linux x86_64，py3.8.10，2C/7.6G）：
  RDA 必须 py3.8 兼容 + 零依赖（stdlib only）。
- ZCode server 无 headless 会话入口（session-control 未上远端链路，源码核实）；
  本机无 sshpass/plink/expect → 传输层选 paramiko。
- 密码认证（不装公钥，用户要求）；ZCode 桌面端与 RAO 无交互（daemon 仅 loopback），
  应用户要求已把远端 zcode-server daemon 干净停机（`zcode stop`，可随时重连自启）。

### 设计定稿
- docs/DESIGN.md v1.0：半自主 v1 定义（远端自适应执行+升级提问；规划归主 agent，
  协议留 `planner` 插槽）、RAO wire protocol v1、6 工具契约、预算双端强制、
  边界与 roadmap（R3 源码路线等 6 项明确出界）。

### 工程约定
- 正本协议在 `src/rao/protocol.py`；`rda/protocol.py` 为部署副本，
  `test_protocol_sync` 防漂移，改动后跑 `scripts/sync_protocol.py`。
- 分支：feature/remote-agent-orchestrator（main 为空基线），完成合回 main 打 tag。

## 2026-11-20（续）：迭代 v0.2 / v0.3 / v0.4

按用户要求把 roadmap 结构化为三个迭代并全部实现，每迭代独立分支、全量测试、
合并 main、打 tag。

### 迭代一 v0.2.0（feature/v0.2-orchestration-enhancements）
- `ensureWorkspace`：goal 支持 {repoUrl, path, branch?}——RDA 幂等 clone 或
  fetch+checkout+ff-merge（分叉降级为 warning 假设，不强改用户状态）。
  踩坑：shlex 单引号在 cmd.exe 失效 → 平台感知引号助手；协议路径校验放宽为
  双平台绝对路径（POSIX / Windows 盘符）。
- 跨设备 DAG：`remote_dispatch_dag`/`remote_dag_status`——拓扑调度、
  success/lenient 双策略、策略违规传递跳过、环拒绝、dag 记录落盘。
  踩坑：策略违规（partial 依赖）曾卡死 pending——补传播规则。
- 报告历史/对比：`remote_reports(list|get|diff)`，diff 含 regressions 判定。
- 真机验收新增 T11（远端 clone）/T12（DAG 链）/T13（报告 diff）。52 测试。

### 迭代二 v0.3.0（feature/v0.3-rda-daemon）
- rda_daemon.py：常驻 daemon（TCP loopback + token，daemon.json 0600 +
  心跳），goal 事件缓冲 + 落盘 + attach 重放（seq 序号），inject/status/list/
  shutdown；client-bridge（os.read stdin 避免读预缓冲；read1 socket 泵避免
  BufferedReader 凑满 4096 才返回）。
- 传输层双通道：TcpDaemonChannel（本地测试直连）+ SshDaemonChannel（SSH 桥），
  共享 _DaemonLink 行框架（握手与读流共用缓冲——修复旧实现丢弃同 chunk 后续行）。
- GoalRun._pump_daemon：断线 → 重连 + attach + seq 去重重接循环，预算
  RAO_RESUME_MAX；RAO_TRANSPORT_MODE auto|spawn|daemon（auto 探测回退）。
  真机验收 T14（daemon 闭环）/T15（断线重接恢复）/T16（stop）。59 测试。
  踩坑：远端 cmd_start 未建 ~/.rao 目录；ping 的 _local_client 超时异常未捕获
  导致永远"失败"→ ensure_daemon 反复拉孤儿 daemon；bridge BufferedReader 读流
  阻塞——全部修复并记录。

### 迭代三 v0.4.0（feature/v0.4-hardening）
- 凭据链：env > OS keyring（可选依赖，缺失优雅降级）> 配置文件；
  devices 与 transport 统一走一条链。
- 规划器插槽：goal.planner='remote-llm'——RDA 优先跑 RDA_PLANNER_CMD env 或
  ~/.rao/planner.json 下发的命令（模板 {objective}/{recon_file}），产出的
  plan 校验后执行；任何失败回退 recon+ask 并记录假设。真机 T17 端到端。
  68 测试全绿。

### 留给下一棒的话
- 真机偶发（<5%）在 daemon 测试上多为时序竞态，已修三处（见上），如再遇到
  先看 serve-stderr.log 与 RAO_WIRE_DEBUG=1 的 wire 日志。
- MCP 工具面仍是 6 个（DAG/报告/daemon 由现有工具组合覆盖）；如需独立暴露
  dispatch_dag 给主 agent，在 server.py 加薄封装即可。

## 2026-11-21：产品化三个阶段（v0.5 / v0.6 / v0.7）

按用户产品化要求（跨 Agent 独立工具），完整讨论后锁定决策（PRODUCT.md §2），
分三阶段实现。**重要澄清**：编排始终是两层——ZCode/Claude 主 agent 是语义层
"大脑"，Python Orchestrator 是机制层"运行时"（看门狗/并发/预算必须确定性代码）。

### v0.5.0（feature/v0.5-cli-setup）：rao CLI + 注入 + 自动补部署
- rda 运行时 + Skill 收编进包（src/rao/runtime、src/rao/data）→ 可分发
- rao CLI：setup / devices add|list|remove / doctor / uninstall / mcp
- agents.py：检测（PATH+配置目录+桌面安装位置）、备份→合并→幂等写、
  manifest 回滚（uninstall 精确还原）
- provision.py：远端 RDA 哈希比对 + 自动补部署，挂入 GoalRun 在 open_session 之前
  **踩坑**：初次挂到了 open_session 之后 → 远端 cd 失败（远端 shell 是 zsh，
  报"没有那个文件或目录"）→ 调整顺序后 T19 稳定通过
- 真机：rao doctor 检出"远端有 zcode-server、无 claude"；
  rao setup 真实注入 zcode（幂等）+claude，回滚→重装全生命周期演练

### v0.6.0（feature/v0.6-agent-backends）：设备复用 + 能力矩阵 + claude backend
- zcode_store.py：只读导入 ZCode 桌面设备（setting.json）+ 凭据解密
  （AES-256-GCM；Windows 凭据管理器 CredReadW ctypes；候选解码 + GCM 自校验）
  **踩坑**：GCM tag 在密文尾部 16 字节，测试 seal 初版切分反了
- 设备表合并（本地优先，RAO_MERGE_ZCODE_DEVICES=0 关）；凭据链四级
- goal.agent 字段 + RDA claude backend（整目标托管：claude -p stream-json →
  事件映射；maxSteps→max-turns；timeoutMs→击杀看门狗；远端无 claude 快速失败）
- devices_list 能力矩阵（is_agent:false 诚实字段）+ Skill 硬规则
  **踩坑**：测试 shim 的 .cmd 路径反斜杠被转义链搞成 formfeed → 改 %~dp0 方案
- 真机 T20（能力字段）/T21（无 claude 快速失败，报错清晰）

### v0.7.0（feature/v0.7-release）：发布就绪
- pyproject 构建 sdist/wheel，twine check PASSED
- plugin/ 目录：ZCode marketplace 分发形态（mcpServers→`rao mcp`，含 Skill）
- Codex 检测留位（agents.detect_codex，注入未实现，明确标注）
- 文档：PRODUCT.md（产品方案）、README 重写（CLI 优先）、HANDOVER 终稿

## 2026-11-22：真实使用问题修复（v0.9.0）

用户在新 ZCode 会话实测（sess_e05cbf8c"查询远程设备列表"）暴露 4 个真 bug + 2 个
易用性问题，全部修复并以真实场景测试锁定：

### 修复清单
1. **[P1] SSH 桥读泵超时死亡**：`socket.create_connection(timeout=5)` 的超时传导给
   makefile → 桥读泵在 5 秒事件静默后 TimeoutError 死亡（v0.8 前静默死、事件流冻结、
   alive() 恒 True 永不重连）。修复：分离读写文件对象（共享 makefile("rwb") 非线程
   安全）+ `sock.settimeout(None)` + 泵死亡即杀桥进程（EOF → orchestrator attach 恢复）。
   本地桥 5 轮 steer 全部送达。
2. **[P2] steer 送达回执**：daemon inject 回执带 queued 状态（delivered/pending/
   dropped）+ engine 未就绪的 pending 队列；_DaemonLink.write_line 同步等回执。
3. **[P2] durationMs 虚高**：finish 公式硬编码 600000 预算 → 改用引擎真实起始时间。
4. **[P2] collect/status 跨进程回载**：持久化 runs/<goalId>.json 回载兜底。
5. **[P2] dispatch 探针/clone 不一致**：protocol 回填到 prepared 基底再 deepcopy。
6. **[ops] daemon 旧内存代码**：provision 上传后远端 daemon 仍跑旧代码（哈希比对
   上传后恒等，永远检测不到）→ daemon 自报 codeHash（daemon.json）→ 不一致即重启。
7. **[P1] 控制面/数据面分离**：steer/cancel 改走独立短连接（`rda_daemon.py
   inject-one`，fresh on-device connection + 回执确认），不再与事件桥共享通道。
8. **[产品] `rao run` CLI**：一条命令远端执行（无 MCP 依赖，手机端会话经 Bash 可用）。
9. **[产品决策] 移除 ZCode 设备/凭据导入**：设备仅由用户配置（用户明确要求）。

### 验证
- test_real_usage.py：RU1（用户原始 HTTP 场景全链路）/ RU2（门闩 steer ×3 轮）/ 
  RU3（durationMs）/ RU4（跨进程 collect）/ RU5（无 protocol dispatch）/ RU6（rao run）
- 全量 84 测试绿；真机 daemon 时间线核实（sleep 20 真实执行 20s，steer 竞态由
  门闩模式消除）

## 2026-11-22（续）：远端 Claude 落地 + 真实场景修复（v0.10.0）

### 远端 Claude 安装
- Node v10 → v20.20.2（NodeSource，无 npm → sudo 装 nodejs）
- Claude Code 2.1.197 → 自更新升 2.1.330（原生二进制分发，bin/claude.exe 381MB）
- API 模式配置部署：~/.claude/settings.json（env: ANTHROPIC_API_KEY/BASE_URL/MODEL=
  deepseek-flash），chmod 600；用户填 key/URL 后冒烟成功（DeepSeek 网关接受
  deepseek-flash[1m] 模型串）

### 三个修复（本地桥确定性复现 → 真机验证）
1. **桥读泵 5 秒超时死亡（B1 终版根因）**：`socket.create_connection(timeout=5)` 的
   超时传导给 makefile → 读泵在 5 秒事件静默后 TimeoutError 死亡 → os._exit(3) →
   事件流冻结。修复：`sock.settimeout(None)`（事件流阻塞读）。
2. **queue_steps 重算条件 `<` bug**：steer 的 run: 指令追加后恰逢长度相等 → 不重算 →
   steered 步骤被吞。修复为 `!=`。
3. **claude 探测回退缩进错误**：回退循环命中包内二进制后仍无条件报 not found
   （emit/return 缩进在 for 循环后、if 块内）→ 修复缩进 + 回退候选加入包内二进制
   （claude 自更新会删除 /usr/bin/claude 链接并原地更新包内二进制）。
4. **daemon 多实例堆积**：provision 重启失效多次累积 → 不同版本 daemon 并存 →
   goal 桥随机连旧实例 → "claude CLI not found" 取决于桥命中哪个实例。
   修复：单实例保证（pkill 所有 serve → 确认全停 → 启动一个 → ping 验证）。
5. **事件镜像对账（v0.9.1）**：goal 终态后从 daemon status-one 回载权威事件缓冲
   （SSH 流事件丢失的观测兜底），event_seqs 填 1..N。

### 真实场景测试（test_claude_real.py，真机 Claude 全链路）
- TC-A claude backend 冒烟 / TC-B 开放性任务自主执行（创建脚本→运行→写工件，
  真机 artifact 断言）/ TC-C 运行中取消 / TC-D constraints 透传
- T21 改造：回退探测命中包内二进制后，需同时移走链接与包内二进制才能模拟"无 claude"
- 90 测试全绿；tag v0.10.0 推送 GitHub

## 2026-11-27：v0.11.0 发布收尾

### 版本号收敛（修复漂移）
- 现状问题：pyproject=0.5.0、cli --version=0.5.0、__init__=0.1.0、master 协议
  masterVersion=0.10.0、dist/ 仅 0.5.0 产物 —— 五处不一致。
- 修复：`src/rao/__init__.py::__version__ = "0.11.0"` 为唯一来源；
  pyproject 改 `dynamic = ["version"]` + `[tool.setuptools.dynamic] attr = rao.__version__`；
  CLI 与 master 协议均读取它。今后只改一处。

### README 与真实布局对齐
- 修正：rda/、skills/ 顶层目录（v0.5 已并入 src/rao/runtime、src/rao/data/skills）；
  工具数 6 → 9（含 DAG/报告）；用例 39 → 90；移除重复的旧"快速开始"与
  过期的环境变量说明；补充传输模式（ssh/node）与凭据链。

### 节点模式并入确认
- feature/v0.10-node-mode 与 main 同点（c10c9cb），已完全合并（含 MIT LICENSE 与
  个人路径/IP 脱敏提交）；无待合并提交。

### 新增文档
- docs/DEPLOYMENT.md：从零部署到真机跑通（控制机/设备准备、SSH 与节点双模式、
  Agent 注入、远端 Claude 安装与 API 模式、验收清单、排障、卸载回滚、端口目录速查）。

## 2026-11-27（续）：社区补丁评审与 v0.11.1

收到外部补丁（6 项），逐条核验**全部属实**并合入；评审中另发现 1 处同类遗漏，
一并修复。

| # | 级别 | 问题 | 核验/处理 |
|---|---|---|---|
| 1 | P0 | devices.py `DEFAULT_CONFIG_PATHS[1]` 在全新克隆（列表仅 1 项）下 IndexError，CLI/MCP 全部入口崩溃 | 属实（v0.8 收窄列表后未同步兜底）；改为 `[0]`，全新克隆实测正常 |
| 2 | P1 | test_v06「claude 缺失」用例在装有 claude 的机器稳定失败 | 属实：RdaProc 是子进程，`monkeypatch.setattr(shutil.which)` 无法生效；且 v0.10 回退探测会命中本机二进制。改为子进程清空 PATH + 回退二进制存在时 skip |
| 3 | P1 | test_node_mode 把节点注册进真实 `~/.rao`，留下假设备 | 属实（实测 `~/.rao/nodes.json` 残留 `mo`）；fixture 注入 `RAO_STATE_DIR`，子进程显式传递 |
| 4 | P1 | rda_daemon 的 `RAO_DIR` 硬编码 `~/.rao`，无视 `RAO_STATE_DIR`（与 master/devices 不一致） | 属实；改为 `RAO_STATE_DIR or ~/.rao` |
| 5 | P2 | test_mcp_server 在节点设备（port=None）上 `int(None)` 崩溃，收集中断 | 属实（node 设备 port 确为 None）；显式判空 |
| 6 | P2 | test_real_usage 同上；缺凭据门禁；RU6 硬编码 Windows 路径 | 属实；判空 + 凭据门禁 + `shutil.which("rao")`/`-m rao.cli` 跨平台 |

**评审补充修复（补丁未覆盖）**：`test_mcp_server._params()` 把子进程 env 过滤成仅
`RAO_*`（丢失 PATH/HOME），导致子进程把 `master-token` 写进真实 `~/.rao`，且
跨平台不可移植。改为继承完整 env + 注入临时 `RAO_STATE_DIR`；实测测试后 `~/.rao`
保持干净（仅保留真实注入产物 backups/manifest.json）。

清理：删除此前测试污染残留（`~/.rao/{nodes.json,master-token,daemon.json,goals/}`）。
验证：90/90 全绿（含真机 T1–T21 / TC-A~D / RU1–R6）。


## v1.0.0 (2026-11-29) — Node.js/TypeScript 重写 + P1/P2/P3 借鉴落地

- **全量重写**：src/rao（Python）→ src/*.ts（TS，ES2022/NodeNext strict）+
  零依赖运行时 `src/runtime/*.mjs`（Node >= 18）。Python 归档于
  legacy/python-v0.11.1。
- 移植并真机复验：orchestrator（粘性终态/预算 fail-closed/槽位/重连 seq 去重）、
  daemon（bridge/节点拨出/inject-one 控制面/配对）、MCP 9 工具、DAG、
  报告 diff、CLI（setup/devices/doctor/run/pair/uninstall/mcp）。
- P1 borrow：operationId 幂等账本（变更型工具强制）+ 稳定错误码表 + LIMITS。
- P2 borrow：Noise_IK_25519_ChaChaPoly_SHA256（prologue 绑定 nodeId、重放/
  篡改 fail-closed；主控与设备共用 canonical noise.mjs）、盲转发 relay
  （join 后零解析）、设备配对 v1（一次性码 + 密钥持有登记）。
- P3 borrow：AGENTS.md 仓库不变量 + docs/TEST-POLICY.md 测试政策。
- 字段 bug 修复（真机 T 系列发现）：
  - client-bridge/master 链路 connect({timeout}) 安装空闲超时 → 安静阶段
    （wait_file）桥被杀、事件断流；改为一次性 connect guard（Python
    settimeout(None) 对齐）。
  - claude backend spawn 参数重复 argv[0] → CLI 把二进制路径当 prompt；
    修复后远端 hostname 闭环验证通过。
- 测试：137 个用例（vitest，L1-L5 无外部网络）+ 真机 T1-T6
  （scripts/device-verify.mjs，目标设备全绿）。

## v1.1.0 (2026-11-29) — 扁平模式（Registry / 两档角色）

- 新增独立服务端 `rao registry`（src/registry/server.ts）：节点目录 +
  route-goal/steer/cancel/status/attach 路由 + goal 台账（内存）+ 授权强制。
  `rao mcp` 移除内嵌监听（breaking，节点设备改为拨入独立 Registry）。
- 角色模型（用户拍板）：`execute`/`initiate` 两档正交能力位，配对时授予、
  服务端权威校验、设备端纵深拒收；`initiate` 必须配对（Noise_IK 身份绑定）。
- INITIATOR 侧：RegistryClient（拨出/重连/Noise_IK）+ RegistryTransport
  （Transport 缝实现）+ 节点清单链路查询合并（devices_list）。
- 台账路由：事件/回执/goal_status 按 goalId 路由回发起节点；
  route-* 命令带 routeAckId 关联；STEER/CANCEL 仅发起者本人可操作。
- 防环：goal 信封 provenance 链 + hopBudget（默认 2）+ CYCLE_DETECTED。
- 修复：runtime .mjs shebang 在 vite-node(vm.Script) 下无法解析
  （测试链 import 失败）——移除 shebang（部署用 `node rda.mjs`）；
  RunStore.saveReport 改单调序列号命名（同毫秒并发保存丢失报告）。
- 测试：144 用例（新增 registry 路由 E2E 9 例：角色/路由/台账/overlay）。

## v1.1.1 (2026-11-29) — Registry 只读状态页

- `rao registry --web <port>`：只读状态页（默认绑 127.0.0.1，`--web-public`
  才绑 0.0.0.0）——节点目录（roles/在线/最后活跃）+ goal 台账（发起者/
  目标/路由状态）。零依赖内联 HTML，2s 轮询 /status。
- 安全口径：仅元数据，不展示 goal objective/plan 明文，不含 token/密钥。
- 附带修复：goal 台账容量上限（500 条，淘汰最早——此前无限增长）；
  台账写入统一走 ledgerPut（同 goalId 重派发保持插入序）。
- 测试：146 用例（新增 registry-web 2 例）。

## v1.1.2 (2026-11-29) — 修复：`rao registry --web` 实际未生效

- v1.1.1 发布提交里 CLI 的 --web 选项与 startWeb 调用因 shell 补丁静默失败
  而缺失（--web 被接受但被忽略）；横幅模板占位符未求值。本提交补齐并
  实测：--web 9701 启动后 /status 与状态页均正常。
- 教训（对应 AGENTS.md 测试纪律的缺口）：CLI 层缺测试——后续为
  registry 启动横幅/参数解析补 CLI 级测试，禁止用无断言的 shell 补丁
  修改多行代码。

## v1.1.3 (2026-11-29) — 修复全局安装空壳 / 报告排序 / 部署手册残留

- **P0 全局安装空壳**：ESM 入口守卫用字符串比较 `argv[1]` 与
  `import.meta.url`——npm link/全局安装经符号链接暴露时两者永不相等，
  进程静默退出（`rao --version` 无输出）。四个入口（cli.ts / relay /
  rda.mjs / rda_daemon.mjs）统一改为 realpath 比较。
- **P0 关联**：`rao-relay` 的 dist 文件缺 shebang，而 npm 的 shim 直接
  执行 JS 文件（不经 node）——全局 rao-relay 被 shell 误解析。补 shebang。
- **P2**：`listReports` 字典序在同毫秒报告（`-1` 后缀）下颠倒，
  diff 会取错基线。改为 `(stamp, seq)` 数值排序。
- **P2**：docs/DEPLOYMENT.md 清除 Python 残留（依赖/安装/凭据环/MCP
  条目示例/goal 示例/验收命令）。
- 测试：152 用例（新增 binlink 回归 5 例：符号链接执行、rao-relay
  横幅、shebang、isDirectRun 导出、copy 退化路径）。

## v1.1.4 (2026-12-02) — 修复双角色注册 + ESM require（部署期报告）

- **P1 双角色节点无法注册**（报告问题 1，两处缺陷叠加）：
  - `cmdPair` 未把配对响应里的 `roles` 写入 node-key.json；
  - daemon 注册帧从不携带 `roles`；服务端又以串联相等做强校验，
    于是任何非默认单角色组合都必然 `roles mismatch` → 无限重试。
  - 修复：roles 落盘 + 注册帧携带 + 服务端以配对登记为权威（claimed
    仅自报，偏差告警不拒绝，兼容旧 node-key）；客户端默认角色收敛为
    最小权限 `["execute"]`；握手失败时透出服务端真实原因，不再包装成
    `malformed ik2 frame`。
- **P1 `rao pair` CLI 崩溃**（报告问题 2）：ESM 里残留裸
  `require("node:net")`（同函数已静态 import connect，属影子语句）——
  删除；新增 ESM 门禁测试：未绑定 createRequire 的源码文件禁止裸
  require（含运行时 .mjs）。
- 附带加固：daemon 链接失败日志不再打印完整堆栈；cmdPair 在 registry
  无 noise 密钥（masterPub 为空）时明确失败；RegistryClient 缺 masterPub
  时给出"重新配对"的明确错误。
- 说明：报告关于 `devices.ts` keyring 的判定不成立——该文件已有
  `createRequire(import.meta.url)` 绑定，未装 keyring 时按设计回退配置
  文件（实测 `passwordOf → from-config`）。
- 测试：159 用例（新增 roles-dual 4 例、cli-pair/ESM 门禁 3 例）。

## v1.1.5 (2026-12-07) — 节点链路自愈（跨机失效报告）

报告：跨机 EXECUTOR 派发后链路 `write EPIPE`，重连持续 `EHOSTUNREACH`，
重启 daemon 才恢复；本地回环不复现。我们在 Windows↔Linux 真实网卡上
（含 40s 静置后派发）未能复现 mac 侧现象，但报告揭示的代码缺口全部属实，
且正好构成"静默死链 → 首次写入 EPIPE → 不自愈"这一故障类：

- **无内核 keepalive**：双方 socket 增加 `setKeepAlive(true, 10000)`。
- **无应用层心跳**：daemon 每 15s `ping`，45s 无 `pong` 判定链路死亡并
  自动重连（修掉了"必须人工重启 daemon"）；周期可用
  `RAO_LINK_HEARTBEAT_MS` / `RAO_LINK_PONG_TIMEOUT_MS` 覆盖（测试用）。
- **registry 不回 pong**（心跳引入时发现的配套缺口）：补齐，否则
  45s 后周期性重连会打断长 goal；已加"真实 registry 下超时周期内不断链"
  的回归测试。
- **daemon 主链路缺 `status` 处理**：registry 的 `goalEvents` 对账永远
  拿不到快照 → 补齐 `goal_snapshot` 应答。
- **registry `sendToNode` 写失败无处理**：现在写失败立即标记节点离线、
  销毁 socket 并抛出，避免"registry 认为在线 / 节点已断"的两侧分叉；
  `writeLine` 同样不再向协议处理器抛异常。
- **诊断**：socket error 日志带 `code/address/local`；daemon 链接失败不再
  dump 完整堆栈。
- **跨机闸门**：新增 `scripts/registry-verify.mjs`（真实网卡 Registry +
  远程 EXECUTOR + 本机 INITIATOR；可配 `--idle-ms`，默认 30s；校验连续
  两次派发成功且日志零 `master link lost`）。本次以 `--idle-ms 50000`
  （> pong 超时）通过：零断链、两次 success。
- 测试：162 用例（新增 link-heartbeat 3 例：无 pong 自愈、有 pong 不断链、
  status 快照）。

## v1.1.6 (2026-12-08) — 跨机报告跟进：EPIPE 写语义、监听清理、自愈兜底

报告结论：根因判定为 macOS 企业零信任/EDR 对**后台无 tty 进程树**的网络
策略（前台/launchd 托管可用）。我们逐条核对后：

- **§4.1 未采纳（证伪）**：报告称握手应答被 `session.send()` 加密、消耗
  nonce。实际服务端路径中 `writeLine` 闭包引用的是 handleConnection 的
  `session`，在 `onRegistered` 之前仍为 null——应答是明文 `{e,pl}`。新增
  运行时断言：注册应答明文、registry 首条业务帧 `n=0` 且设备可解密
  （`tests/noise-link.test.ts`），在当前代码上通过。
- **§4.2 采纳**：`socket.write()` 对已关闭对端不抛异常（返回 false +
  异步 error），v1.1.5 的 try/catch 抓不到 EPIPE。`sendToNode` 写前检查
  `destroyed/writable`；socket error/close 处理器统一把节点离线并清 session。
- **§4.3 采纳（可选开启）**：`RAO_LINK_SELFHEAL=1` 时，连续
  `RAO_LINK_SELFHEAL_FAILS`（默认 8）次 connect 失败后，用**子进程**探测
  master；子进程通而本进程不通 → 判定进程级阻断 → `exit(75)` 交由
  supervisor 重启。
- **§4.4 采纳**：`fail()` 先摘 rl/socket 监听再 destroy；连续失败 ≥3 次
  退避下限 1s；重连加 0.5–1.0x 抖动；IPv4 字面量目标显式 `family:4`
  （规避部分 macOS 双栈不回退）。
- **文档**：DEPLOYMENT §7.1 更正为独立 `rao registry`（不再是内嵌）；
  新增 §7.6「后台进程网络被拦截」判定/处置（含 launchd 与自愈开关）；
  TEST-POLICY 增补跨机闸门。
- **脱敏**：测试夹具/脚本/文档移除真实设备 IP、主机名、用户名、密码与
  本机路径；脚本改为必须显式 `--device`，示例统一 `<device-id>`。
- 验证：163 用例全绿；跨机闸门（20s 静置 + 连续两次派发）零断链；
  SSH 模式 T1-T6 通过。

## v1.1.7 (2026-12-09) — daemon 条件重启（修复派发互相击杀）

- **问题**：`SshDaemonTransport.provision()` 在每次 openSession 前无条件
  `pkill 'rda_daemon.mjs serve'`，而 daemon 是 goal 宿主——同设备派发第二个
  goal 会杀掉第一个；重启 `rao mcp` 也会杀掉上一进程留在设备上的 goal。
  起因是 v0.10 单实例保证（多实例堆积字段 bug）被放在了无条件执行位置，
  且 `codeHash` 在 TS 侧从未被读取。
- **修复**（采纳外部补丁 0001-daemon-conditional-restart）：
  - 新增 `rda_daemon.mjs probe`：输出 alive/pid/codeHash/diskCodeHash；
  - `provision()` 先 probe，仅 stale 文件 / 未运行 / codeHash 不符 /
    `serve` 进程数 ≠ 1 时重启；健康单实例不重启；
  - 单实例保证保留：pkill 模式改 `[r]da_daemon.mjs serve`（避免匹配自身
    父 shell）、以 `pgrep | wc -l` 等 0 判"全停"（无 pgrep 回退 ping）、
    超时升级 `pkill -9`；
  - 同设备并发 provision 按 device.id 合并（单飞）。
- 验证：175 用例（新增 12：restartReason/parseProbe/provision mock 三组 +
  真实 daemon codeHash 与 `localHashes().__combined__` 一致性）；
  真机 T1-T6 通过；并发双 goal 真机复验：**两个 goal 均 success，
  daemon pid 未变（未重启）**。
- 已知限制：代码确实更新时重启仍会杀掉运行中的 goal（升级代价，后续可
  在重启前用 daemon `list` 检查并推迟/报错）。

## v1.1.8 (2026-12-11) — 根因更正（macOS 本地网络隐私）+ 测试沙箱护栏

> 本条更正 v1.1.6 对 macOS 后台节点断链的根因判断。v1.1.6 条目为历史
> 记录，保留原文，以本条为准。

- **根因更正**：此前归因于"企业零信任/EDR 对后台无 tty 进程回收网络
  授权"，**不正确**。真实根因是 macOS 15+ 的**本地网络隐私**
  （Local Network Privacy，内核 NECP 执行，Apple TN3179）：
  - 仅限制发往**同子网直连地址**的出站连接；经路由地址、回环、入站不受限；
  - 自动放行 launchd **daemon**、root、Terminal/SSH 启动的命令行工具
    **及其子进程**；**LaunchAgent 不在放行范围**；
  - `start` 拉起的 daemon 在 SSH 会话退出后 2–3 秒内失去放行：已建立
    socket 被置 defunct（写 `EPIPE`），新建连接 `EHOSTUNREACH`；子进程同受
    限制，故 `RAO_LINK_SELFHEAL` 不会触发。
  - `docs/DEPLOYMENT.md` §7.6 整节重写：NECP 内核日志判定（`/usr/bin/log`
    全路径）、三种处置（同网段放行名单 / Registry 放路由可达地址 /
    LaunchDaemon），明确 **不要用 LaunchAgent、tmux、nohup**。
- **测试污染修复**：`tests/link-heartbeat.test.ts` 的 pong 用例未重定向
  `RAO_STATE_DIR`，会读写开发机真实 `~/.rao`（master-token/nodes.json/
  nodes-noise.json），本机 hostname 已配对时还会误报注册失败。已修；
  并新增全局护栏 `tests/setup/sandbox-home.ts`（vitest `setupFiles`）：
  每个测试文件独立临时 HOME、清除继承的 `RAO_STATE_DIR`，文件结束时若
  沙箱出现 `.rao` 直接失败并列出文件——漏设者会在 CI 暴露而不是写坏开发机。
  `tests/sandbox-home.test.ts` 自检护栏存在。
- 有意未改：`src/runtime/rda_daemon.mjs` 内仍写着"企业零信任/EDR"的注释
  ——改运行时字节会改变 `codeHash`，导致所有已部署设备下次派发时重启
  daemon（v1.1.7 条件重启）；留待下一次本就要改运行时的版本顺手更正。
- 验证：177 用例全绿；护栏对故意泄漏用例实测 EXIT=1 并给出定位信息；
  真实 `~/.rao` 在测试前后逐字节不变；补丁不改运行时/wire，未跑真机闸门。

## v1.1.9 (2026-12-13) — 加固补丁：Registry / 链路 / 进程树

> 方案见 `docs/DESIGN-V2.md` §19（P0 清单）。本条只覆盖 P0；P1–P3 见后续条目。

### Registry（`src/registry/server.ts`，wire 向后兼容，未升主版本）

1. **台账只对归属方可写**：`ledgerRoute` 校验 `entry.targetId === from`——
   此前任何已注册节点都能往别人的 goal 里注入伪造的 result / goal_status。
2. **goalId 归属**：同一 goalId 只属于一组「发起方 → 目标」，换人或换目标回
   `GOAL_CONFLICT`；此前台账项会被静默覆盖，原发起方失联。
3. **管理令牌拆分**：`pair-create` 原先认注册令牌，而注册令牌每个节点都持有，
   等于任何节点都能给自己签发 `initiate`。新增 `~/.rao/admin-token`，管理类
   一次性命令只接受**回环来源 + 管理令牌**。
4. **撤销名单**：`node-revoke` / `node-restore`（新增 `rao revoke` CLI），
   `revoked: true` 随登记持久化；被撤销身份注册回 `NODE_REVOKED`，在线链路
   立即断开。恢复只能靠重新配对或 `--restore`。
5. **按行读取带长度上限**（新文件 `src/wire.ts`）：`readline` 会把一行无上限
   缓冲，未认证连接即可撑内存。注册前 32 KiB、注册后 1 MiB，超出回
   `FRAME_TOO_LARGE`。daemon 本地端口同改（运行时零依赖，内联实现）。
6. **未注册连接 10 秒超时、连接数上限**（全局 1024 / 单 IP 32）。已注册链路
   仍然**没有任何空闲超时**（AGENTS.md §4.4 不回退）。
7. **注册 ≠ 上线**：新连接发过一帧合法数据帧，才成为该 nodeId 的在线链路并
   关闭旧连接。此前注册即替换——重放一段抓来的握手就能把在线节点踢下线
   （ephemeral 集合在 Registry 重启后是空的）。
8. **发起端链路心跳**（`RegistryClient`）：注册即 ping，之后每 15 秒一次，
   45 秒没有 pong 重拨；`linkAlive()` 在第一个 pong 之后才为真。此前发起端
   拨通后再不看链路，Registry 整机消失时每次派发都 `RPC_TIMEOUT`。daemon
   侧补「注册后立即 ping」（原先等 15 秒才发第一次心跳）。
9. **relay join 行缺口**：上限检查原先只量「未结束的部分」，整行与换行符同段
   到达时漏过；被拒绝的连接还能换个合法 join 再进来。两处都堵上。

### 引擎（`src/runtime/rda.mjs`）——进程树回收

- 步骤超时 / cancel / `abort()` 回收整棵进程树：Windows 用
  `taskkill /PID <pid> /T /F`，POSIX 以 `detached: true` 起独立进程组后
  `kill(-pid)`。此前只杀 shell：Windows 上孙进程存活并持有 stdio 管道，
  `close` 永不触发，goal 卡死在那一步。
- 不再无限等 `close`：以 `exit` + 1 秒宽限结算。`server &` 这类留下后台进程的
  步骤原先会卡到超时、超时之后也卡住。
- cancel 现在会打断正在运行的 shell 步骤（原先要等步骤自己结束或超时）。
- POSIX 分支（进程组）在 Ubuntu 20.04 上实测通过；**macOS 仍未验证**。

### 实现中发现的、方案里写错或没写到的

- 方案 §6.6 写的「64 KB 行上限」不安全：`goal_snapshot` 带最近 50 个事件，
  Noise 帧又是 base64（约 1.37 倍），很容易超过。改为注册前 32 KiB、
  注册后 1 MiB。
- 方案说 relay 没有 join 行上限——不对，早就有 4096 字节上限，缺的是上面第 9
  条那个形态。
- `write()` 后立刻 `destroy()` 会丢最后一帧（关闭时若还有未读入站数据，内核发
  RST 并丢弃发送缓冲）。Registry / relay / daemon 的拒绝路径都改成 `end()` 加
  兜底 `destroy()`，否则 `NODE_REVOKED`、`FRAME_TOO_LARGE` 这些新错误码对端
  根本收不到。
- 长度上限的缺口不是 relay 独有：我第一版读取器也只量「未结束的部分」，
  被新用例抓到（36 KiB 的注册行分多段到达，换行符在最后一段里）。
- 既有缺陷，**未修**：Windows 上步骤命令以引号开头会失败（`cmd /d /s /c` 的
  `/S` 吃掉首尾引号，`"C:\Program Files\..."` 被截成 `C:\Program`）。不在 P0
  清单里，留到 P2 动引擎时一并修。
- 既有局限，**未解决**：父进程先于超时退出时，Windows 上无法再按树定位孤儿
  进程（`taskkill /T` 只能从活着的根往下找），只是不再挂死。要彻底回收需要
  Job Object。

### 运行时与部署影响

- 改了 `rda.mjs` / `rda_daemon.mjs` 的字节，`codeHash` 变化：SSH 模式已部署
  设备下次派发时 daemon 会条件重启（v1.1.7）。**节点模式不自动下发运行时**，
  需手工更新设备上的 `src/runtime/*.mjs`。
- 混布：v1.1.8 的 daemon 对上新 Registry 能工作，但每次重连后头 15 秒不可
  路由（它要等第一次心跳才发首帧）；v1.1.8 的发起端对新 Registry 无影响
  （首条 route 帧即确认）；新 daemon / 发起端对旧 Registry 无影响。
- 升级后 `rao pair` 必须在 Registry 所在机器上执行，且读 `admin-token`。
- 顺手更正 `rda_daemon.mjs` 里自愈注释的根因（v1.1.8 条说过留到下次改运行时
  一起改）：macOS 本地网络隐私对子进程同样生效，自愈不会触发。

### 验证

- Windows：209 用例全绿（177 → 209，新增 `tests/client-heartbeat.test.ts`）；
  类型检查与构建通过；11 个涉及时序的测试文件连跑 3 遍稳定。
- Linux（Ubuntu 20.04，Node 20.20）：同一套 209 用例全绿，其中包括进程树的
  4 个用例——POSIX 进程组回收在真实 Linux 上生效（方案 V0-4 的 Linux 部分）。
- 真机闸门（设备 `diablo-100`，Linux）：
  - `scripts/device-verify.mjs` T1–T4、T6 通过（T5 需要 `claude`，设备上没有，
    跳过）。T1 把新运行时部署上去并重启了 daemon。
  - `scripts/registry-verify.mjs` 通过：Linux 执行端经 Noise_IK 拨入 Windows 上的
    Registry，静置 30 秒后连派两个 goal 都成功，`master link lost` 为 0。
- 真机闸门抓到一个问题并已修（`b4f3956`）：握手前超时的定时器只在注册成功时
  清除，一次性配对连接关闭后 10 秒照样触发，打出 4 条「no register」误报日志。
  现在连接关闭即清除。
- **未验证**：macOS 上的任何行为（没有设备）。

## v2 P1 (2026-12-14) — core 化

> 按 `docs/DESIGN-V2.md` §19 的 P1 清单分六个提交落在 `feature/v2.0.0`：
> P1-a `f63b0fd` 基础件 → P1-b `58dfc49` 落盘与恢复（+ `be5a461` 测试平台化）
> → P1-c `ab7e607` core 进程 → P1-d `e4542c2` MCP HTTP 与 stdio 桥
> → P1-e `90974b1` CLI → P1-f CI 与文档。逐项结果见 DESIGN-V2 §19.3。

### 形状

- 每台机器一个 `rao core`：一份节点身份与链路、一个编排器、一份 operationId
  账本、两个只绑回环的端口（9730 本地 API / 9731 MCP over HTTP）。CLI、UI、
  MCP 宿主都只是它的客户。
- `src/core/`：`paths`（`~/.rao` 布局）、`jsonfile`（原子写 + 严格 JSON +
  Redactor）、`config`（`core/config.json`）、`credentials`（两个 token）、
  `log`（脱敏、10 MB×5）、`nodelink`（原 `RegistryClient`）、`env`（工具环境
  快照）、`schemas`（API 与 MCP 共用的输入形状）、`service`（CoreService：
  两个前端共用的操作）、`httpguard`/`http`（本地 API + SSE）、`mcp`（每会话
  传输）、`tools`（9 个工具）、`instance`（端口互斥 + runtime.json）、
  `main`（进程）、`client`（CLI 找 core、版本握手、自动拉起）、`state`
  （磁盘清理）。
- `rao mcp` 变成纯 stdio 桥（`src/mcp/bridge.ts`），转发到 9731；读泵死亡
  `exit(3)`。`remote_collect` 默认 25 秒，未完成的 goal 返回 `pending`。
- 调度语义的 v2 增量都在 `src/orchestrator.ts`：派发即落盘、终态立即写、
  `recover()` 重连不重发（10 分钟时间预算）、内存同步/清理、`draining` 拒新单、
  `lookup()` 磁盘兜底。
- P1 仍是过渡态：执行端还在 v1 的 SSH daemon 里，链路还是 v1 线和 v1 配对
  身份（`node-key.json` / `master-token`），设备来自 `legacy.devicesJson`。
  `rao-link/2`、bundle、core 内 executor、`rao migrate` 在 P2。

### 实现中抓到的问题（都修了并带用例/闸门）

1. 本地 API 每个请求 500：路由匹配用 `matchAll` 而正则没有 `g`。只有真实进程
   冒烟 `core-verify.mjs` 抓到。
2. `NodeLink.wrap()` 只在加密会话上计帧，明文注册链路的 nonce 回绕保护永不
   触发。改为每帧都计。
3. 缺失的嵌套配置段（`executor.workspace`）被 zod 当必填；修完又碰到键序不稳
   让 `restartRequired` 误报 `node`，改结构化比较并固定键序。
4. `remote_status` 的 `goalId` 未校验直接拼路径（`../../x` 可读任意 `.json`）。
5. `DaemonChannelBase.connectAndStart` 失败不关链路，每次失败泄漏一条 SSH 连接；
   daemon 的 `unknown goalId` 改为 `GOAL_NOT_FOUND`，恢复立即失败。
6. `devices_list`/设备接口把 SSH 密码交给模型（v1 遗留）；core 的设备列表只给
   `authConfigured`。
7. 长驻进程里 `transportMode: auto` 的 v1 行为是每进程探测一次 daemon、失败就
   永久 spawn 模式（不可 attach）——改为按设备、5 分钟过期；设备不可达不回退。
8. 重启恢复遇到「设备还没出现在节点目录」时不能立刻判死：改为留在盘上每 5 秒
   重试至恢复预算用完。
9. 失败/attach 的 `GOAL_NOT_FOUND` 在恢复预算内也会立即失败（不再耗完预算）。
10. `setState` 对同状态重复记日志（SSE 多出重复条目），只记状态迁移。
11. Linux 上 `rename` 文件到非空目录是 `EISDIR`（不重试），Windows 是 `EPERM`
    （重试）——第一版重试用例只在 Windows 成立，改成用 stub 强制瞬时错误来测。

### 验证

- Windows：311 用例全绿，`core-verify.mjs`（真实 core 进程，30 项）与
  `cli-verify.mjs`（20 项）通过。
- Linux（Ubuntu 20.04，Node 20.20.2）：P1-c 快照 290 用例全绿，`core-verify`
  含 `[::1]:9730` 通过；p1-f 提交后在 Linux 上复跑全量（见该提交）。
- 真机 `diablo-100`（经 SSH daemon 传输）：
  - `recovery-verify.mjs`：进程 A 派发 8 秒 goal 后不收尾硬退出，进程 B 3 ms
    恢复、重新 attach、回放 started/progress/step_result/result 落盘 done；
    未知 goal 369 ms 失败。
  - `run-verify.mjs`：`rao start` → `rao run --device diablo-100 'echo core-run-ok'`
    → 记录 `done`（origin `rao-run`）→ `rao status` → `rao stop` 全通过。
- CI 矩阵已写入 `.github/workflows/ci.yml`（三平台 + 两个进程闸门），尚未在
  GitHub 上运行；**macOS 未本地验证**。

## v2 P2 (2026-12-14) — rao-link/2、rao server、join bundle、executor 进 core、删 SSH

> 设计见 `docs/DESIGN-V2.md` §6–§11、§14、§17、§18；逐项实施结果见 §19.4。
> 两个提交：代码（链路/服务端/bundle/管理/executor/join/migrate/移除清单）+
> 规范与文档（AGENTS.md §17.1、TEST-POLICY §17.2、CI 加 `cluster-verify.mjs`）。

### 形状

- **链路**：`NodeLink` 与 `RegistryServer` 升 `rao-link/2`。Noise_IK v2
  （prologue 绑定 nodeId），token/roles/caps/version 只在加密载荷里；首次登记凭
  bundle token，之后公钥必须与登记一致；`confirm` → `ready` 才替换旧连接，未确认
  5 秒销毁；被替换的一侧 `conflict` 10 分钟；`revoked` 永久停止；v1 节点回
  `LINK_VERSION_UNSUPPORTED` 并入审计。server 心跳 30 s / 90 s，节点 ping
  15 s / 45 s，退避 0.5→30 s 带抖动。
- **server 状态**（数据目录 `~/.rao/server`）：`server-key.json`、`nodes.json`、
  `bundles.json`（只存 token 的 sha256）、`local-admin.token`、`audit.log`
  （JSON Lines 10 MB×5）、`server.json`。`rao server init|status|nodes|bundle|
  revoke|admin-reset|audit`；`rao-server` 入口；`rao registry` 别名。
- **管理帧**：`admin` 角色节点经链路，或回环 `local-admin` 连接；op 覆盖
  overview / nodes.list / nodes.revoke / bundles.create|list|revoke / goals.list /
  audit.tail；`bundles.create` 按 `adminReqId` 去重；非 admin `ROLE_DENIED` 入审计。
- **路由**：`route-goal` 等执行端 `goal_accepted/goal_rejected`（3 秒超时视为
  入队；拒绝带回策略码并删台账）；只有目标的 executor 能把事件/回执/状态往回发；
  `route-attach` 在台账丢失时凭 `attached.initiatorId` 一致才重建。
- **executor 进 core**：直接 import `rda.mjs` 的 `GoalEngine`；`src/core/policy.ts`
  六步策略 + 路径规范化（realpath、`path.relative`、Windows 大小写、符号链接
  逃逸）；接单即写 `state/exec`；重启把 `running` 合成 `failed` +
  `EXECUTOR_RESTARTED`；drain 取消运行中的 goal。
- **接入与迁移**：`rao join`（bundle 校验/指纹/过期、写身份与配置、execute 提示、
  注册成功后丢弃一次性 token）；`rao migrate` 按 §18 逐项搬移/丢弃，幂等。
- **删除**：SSH 传输、provision、`rda_daemon.mjs`、嵌入式 MCP server、配对/撤销
  旧命令、devices.json/keyring/ssh2；`DeviceRegistry` 成为内存目录。
- **Windows 引擎修复**：`cmd /d /s /c` 的 `/S` 吃引号 → 整条命令再包一层引号
  （§11.4）；引擎新增 `env` 选项供工具环境快照使用。

### 实现中抓到的问题

- `rao server` 用 `port ?? this.port ?? ...` 把初值 0 当成端口 0（随机端口），
  `splitHostPort` 的 `|| 9700` 又把 `:0` 变成 9700；两处都改为把 0 当合法值。
- commander 父命令与子命令都定义 `--data-dir` 时父命令优先，`rao server init
  --data-dir` 被静默忽略并写进真实的 `~/.rao/server`；子命令合并 parent.opts()。
  （调试时确实误写了一次开发机 `~/.rao/server`，已清理；这也是为什么本仓测试
  环境护栏要覆盖 CLI 子进程。）
- node/bundles 的异步落盘在授权响应发出时可能还没写完 → 改为同步原子写。
- 发起端只在 link live 时刷新一次节点目录：先上线看不到后上线。`listDevices`/
  `dispatch`/恢复重试都会在链路存活时刷新；`listNodes` 超时回 null（不清空目录）。
- `rao server` 状态页沿用了 v1 的 innerHTML 拼接 → 改 textContent。
- 端口 0 被 `|| 9700` 吞掉导致 core-cluster 用例并行时抢 9700。

### 验证

- Windows：225 用例全绿；`core-verify`(30) / `cli-verify`(20) / `cluster-verify`(17)
  全 PASS。Linux（Ubuntu 20.04，Node 20.20.2）：225 用例全绿 + 三个闸门全 PASS。
- `cluster-verify.mjs` 用真实进程覆盖了：server init（fingerprint+admin bundle）、
  前台 server、CLI 签发 bundle、两个独立状态目录 join、两个 core 经 rao-link/2
  上线、目录下发、`rao run` 由对端 core 的 executor 执行、硬杀发起端 core 后
  重启恢复、`rao server revoke` 立即断链、审计。
- 真机跨机（2026-12-14）：Windows（192.168.0.18）上的 `rao server` + `win-init`
  节点派发 `rao run --device diablo-100 'echo cross-machine-v2-ok'`，由 Linux
  设备 `diablo-100` 的 `rao core` executor 执行成功；`rao server revoke
  diablo-100` 后设备日志 `NODE_REVOKED … revoked:true`，再派发 `NODE_OFFLINE`。
- 未验证：macOS；系统级常驻（systemd/任务计划/launchd，P3）。

## v2 P3 (2026-12-14) — 本地 Web UI、三平台安装器、doctor 平台检查、v2.0.0

> 设计见 `docs/DESIGN-V2.md` §10、§13、§19.5。两个提交：代码（本地 API 补齐 +
> 静态 UI 托管 + `web/` 前端 + 安装器 + doctor + `rao ui` + CI/engines）与文档
> （§19.5、README、DEPLOYMENT、TEST-POLICY、版本 2.0.0）。

### 形状

- **本地 API**：`POST /api/join` 在运行中的 core 上完成接入（校验 bundle、写
  凭据/配置、relink，无需重启；有执行中 goal 时拒绝）；`ANY /api/remote/<op>`
  经 `NodeLink.adminCall` 转发管理帧，非 admin 由 server 回 `ROLE_DENIED`；
  `GET /`、`/assets/*` 托管 `dist/web`（免 token，Host 校验先于静态，CSP
  `default-src 'self'; frame-ancestors 'none'`，no-store/nosniff/no-referrer）；
  错误码到 HTTP 状态映射补全 v2 码。
- **Web UI**（`web/`）：Vite 5 + Preact + TypeScript，构建到 `dist/web`，关闭
  modulepreload polyfill；页面覆盖本机 / 节点 / Goal（派发、SSE 详情、cancel、
  steer）/ 报告与 DAG / 配置 / 接入 / 日志 / Server 管理（overview、节点撤销、
  bundle 签发与撤销、审计）；`#token=` 放 sessionStorage 后移除地址栏 hash；
  `scripts/check-web.mjs` 在 `npm run build` 末尾强制 CSP 构建规则；6 个 jsdom
  组件测试。`rao ui [--no-open]` 打开本地 UI。
- **三平台安装器**（`src/service/installers.ts`）：`rao service install` /
  `uninstall`，`--role node|server`、`--at`、`--account`、`--home`、`--data-dir`、
  `--config`、`--task-name`、`--dry-run`。Linux systemd 用户单元 / 系统服务
  （`rao` 用户与 hardening）；macOS LaunchDaemon/LaunchAgent plist；Windows
  任务计划 XML（UTF-16LE BOM、`conhost --headless`、PT0S、电池不停止、
  RestartOnFailure PT1M×3、StartWhenAvailable、IgnoreNew、server 加防火墙规则）。
  安装时写 PATH/PATHEXT 快照与 `managedBy=service`，卸载前 drain 停 core 并恢复
  `managedBy=none`；`rao start|stop|restart|status --role server` 操作服务。
- **`rao doctor` 平台检查**（`src/core/doctor.ts`）：配置解析、凭据权限、v1
  残留与 devices.json、core/版本握手/链路、端口占用、环境快照；Linux 单元与
  linger；macOS 受保护目录与本地网络隐私特征；Windows 代理绕过、保留端口段、
  任务 XML 设置、server ACL；任一 fail 退出码 1。
- **`engines`** 提到 `>=20.19.0`；CI 用 Node 20.19.0，`typecheck` 含 web，
  `build` 含 vite + CSP 检查，`npm test` 含 web 组件测试。

### 实现中抓到的问题

- **本地 API 统一脱敏把一次性 bundle 打码**：`/api/remote/bundles.create` 的
  `rao-join://…` 经 Redactor 变成 `rao-join://***`，UI 无法复制。该签发响应改走
  `okRaw`（唯一例外，写入 AGENTS.md §3 与 DESIGN-V2 §9.1）；日志与其余响应仍
  脱敏；补了集群用例断言可解析且日志无 token 文本。
- **POSIX 测试夹具**：doctor 健康用例默认 0644 写 `credentials.json`，Windows
  无权限检查通过，Linux 上被 0600 检查判 fail；夹具在 POSIX chmod 0600。
- **Windows 任务卸载残留 core**：`schtasks /End` 不保证终止子进程；卸载前先
  drain 停 core，`--home` 也用于定位状态目录。
- **Windows 任务 XML 编码**：`schtasks /Create /XML` 拒绝 UTF-8 → UTF-16LE BOM。
- **任务窗口**：`conhost.exe --headless node.exe …` 包装，「启动」类任务不弹窗。
- **server CLI 忽略 `--config`**：`rao server init` 总读写
  `<data-dir>/server.json`，系统安装的 `/etc/rao/server.json` 收不到
  `--public-host`；init 与机上管理 CLI 改按 `--config` 读写配置，补测试。
- 删除 `package.json` 中指向不存在产物的旧 `exports`；CI 固定 Node 20.19.0
  以验证引擎下限。

### 验证

- Windows：**262 用例**（25 文件，含 web 6、installers 16、doctor 10、
  server-cli-config 1）全绿；`core-verify`（32 项）/ `cli-verify`（20 项）/
  `cluster-verify`（17 项）PASS。Linux（Ubuntu 20.04，Node 20.20.2）：
  **262 用例**全绿 + 三个闸门全 PASS。
- 真机 Linux（`diablo-100`）：systemd 用户单元 + linger 安装运行；新 SSH 会话
  同一 pid；doctor 全 ok；drain 停止 inactive；`rao start` 经管理器拉起新 pid；
  `kill -9` 后 `Restart=on-failure` 拉起新 pid；`rao service uninstall` 移除
  单元（临时目录清理，linger 恢复）。
- 真机 Windows：任务计划 `rao-core` 经 `conhost --headless` 启动 core；doctor
  检查通过；`rao stop` drain 后退出；`rao service uninstall` 先 drain 再删除
  任务（`schtasks /Query` 确认任务不存在）。
- 浏览器全流程（Windows，内置 Chromium 内核浏览器）：打开 `rao ui` 地址 →
  首页 / 节点 / Server 管理 → 在 UI 签发 `ui-exec` bundle → `rao join` 接入独立
  core → 在 UI Goal 页派发 `echo ui-browser-ok`，SSE 显示 `step_result` 与
  `done` → 刷新后 sessionStorage 恢复 token → 在 UI 撤销 `ui-exec`（confirm）
  → server 显示 `online:false, revoked:true` 且执行端链路断开。
- 仍未验证：macOS 全部内容；Windows 任务的无窗口/断电/睡眠恢复实测；GitHub
  Actions 首次运行；Chromium 以外的浏览器。

## v2.0.0 follow-up (2026-12-17) — 评审 P1/P2/P3 修复与 Web 管理页完成

> 逐项记录见 `docs/DESIGN-V2.md` §19.6。提交在 `feature/v2.0.0` 上。

### 修复

- **P1 executor 内存保留**：终态记录按 `runsMaxTerminal`（500）+`runsRetentionMs`
  （1 小时）驱逐，`finishGoal`/定时器调用 `sweep()`；`recover()` 不再把所有
  `state/exec/*.json` 读进内存（只为 `running` 生成 `EXECUTOR_RESTARTED` 写回），
  attach/status/inject/重复 goal 去重懒加载磁盘记录；`writes` 表结束后清理。
- **P2 server 授权**：`list-nodes` 在角色检查之后（仅 `initiate` 或 `admin`；
  只有 `execute` 收到 `ROLE_DENIED` 并入 `route_denied` 审计）；
  `service.refreshNodes()` 对非 initiate/admin 直接返回 []，避免无谓的拒绝审计。
  `ledgerRoute` 的 `error` 帧先校验发送者是否为 pendingAttach/ledger 的目标，
  否则不清理不转发并入审计。
- **P3**：NodeLink 改用 `wire.ts` 带长度上限的 `attachLineReader`（preAuth 32 KB /
  line 1 MB，超限 `line too long` 断链）；关联 ID 改 128 位 `randomBytes(16)`；
  server `adminReqDedupe` 每次管理操作清理过期项并限制 1000 条（TTL 可注入测试）。
- **接口细节**：`PUT /api/config` 修成 RFC 7386（null 删除键）；executor 配置
  （含 env）保存与 `rao env refresh` 后对运行中 executor 立即重配，不再要求重启；
  初始已加入节点 `/api/join` relink 后 executor 跟随新 link（`setSend`）；goal
  快照补 `objective/workspace/agent`；server overview 补 `publicAddress`、nodes
  补 `peer`。

### Web 管理页

- 配置页改为结构化 executor 表单（白名单/默认 workspace/发起方/agents/开关/
  并发/env JSON），带前端校验、env 删除补丁、保存即生效提示、只读身份与 core
  摘要、工具环境快照查看。
- Server 管理页补全：概览对外地址/监听/数据目录、节点 peer/能力/lastSeen、
  bundle 可选 TTL 与一键复制、Server 台账、可读审计表、5s 自动刷新。
- 节点/Goal/日志自动刷新；Goal SSE 事件按 kind 格式化（step_result 输出可见），
  详情显示 objective/workspace/steps，支持 builtin/claude 后端；报告页支持对比；
  接入页成功后立即刷新头部并跳转配置，补充远端 SSH 隧道说明；按角色隐藏不可用
  标签页。Web 组件测试 6 → 9。

### 验证

- Windows：**273 用例**（25 文件）全绿；`core-verify`(32) / `cli-verify`(20) /
  `cluster-verify`(17) PASS。Linux（Ubuntu 20.04，Node 20.20.2）：**273 用例**
  全绿 + 三闸门全 PASS；CSP 构建检查通过。
- 真机 Web 流程（Windows admin 9735 + server 9700 ↔ Linux `linux-web`）：
  管理员 UI 签发 bundle → Linux `rao join` → SSH 隧道打开 Linux 本地 UI → 配置页
  保存 workspace 白名单/default/`RAO_WEB_TEST=from-web`，提示立即生效，同 pid
  配置文件落盘 → 管理员 UI Goal 页不填 workspace 派发
  `echo web-real-ok-$RAO_WEB_TEST` → SSE `step_result` 显示 `web-real-ok-from-web`
  且 `done` → Server 台账/审计可见；另在未接入的 Windows core 上从接入页粘贴
  bundle，无需重启变为 `web-join [initiate] live`。临时资源已清理。
- 仍未验证：macOS；GitHub Actions 实跑；Chromium 之外浏览器。

## main follow-up (2026-12-18) — 审计轮询、initiators 语义、executor 归属校验

> 最新代码（`24d5fae`）先 fast-forward 合入 `main`，之后在 `main` 上开发；
> 逐项记录见 `docs/DESIGN-V2.md` §19.7。

### 修复

- **审计轮询（P2）**：`handleAdmin` 只对变更型 op（`nodes.revoke`、
  `bundles.create`、`bundles.revoke`）的成功写 `admin` 审计；只读
  `overview`/`dashboard`/`nodes.list`/`bundles.list`/`goals.list`/`audit.tail`
  成功不写，失败与 `admin_denied` 仍写。新增只读聚合 op `dashboard`
  （overview+nodes+bundles+goals+audit）；Web Server 管理页改用一次
  `/api/remote/dashboard` 且轮询 5s → 15s。`AuditLog.tail` 改为从文件尾部按
  64 KB 块倒读（最多 8 MB，读够 n+1 个换行即停），不再 `readFileSync` 整个文件。
- **initiators 空输入（P3）**：配置页留空按 `*`（允许所有），显式 `none` 才是
  `[]`（拒绝所有）；已有 `[]` 在表单显示 `none`；标签/说明同步。补组件测试。
- **executor 归属校验（P3）**：server 转发给执行端的 `status`/`attach`/`inject`
  帧带上调用方 `initiatorId`；executor 对 `status`（错→`error ROLE_DENIED`）、
  `attach`（错→`error GOAL_CONFLICT`，不 replay）、`inject`（错→`receipt
  dropped "not your goal"`）、重复 `goal`（错→`goal_rejected GOAL_CONFLICT`，
  不 replay）校验 `ExecRecord.initiatorId`；server pendingAttach 失败应答沿用
  执行端 `code`。新增 executor 单测与 server 透传断言。

### 验证

- Windows：**277 用例**（26 文件，web 10、audit 1）全绿；三个进程闸门 PASS。
  Linux（Ubuntu 20.04，Node 20.20.2）：**277 用例**全绿 + 三闸门 PASS；CSP
  构建检查通过。
- 真实 server 冒烟：只读 `rao server status/nodes/audit` 后 `audit.log` 中
  `admin` 条目为 0；`rao server bundle` 后为 1（`bundles.create`）。

## main follow-up (2026-12-18, patch 0003) — 节点服务安装/属主/重启/环境快照与审计显示

> 审查并合入补丁 `0003-v2-node-service-install-and-audit.patch`；逐项确认问题后
> 在 main 上合入并修正几处遗漏。记录见 `docs/DESIGN-V2.md` §19.8。

### 合入内容

- `src/service/installers.ts`：`resolveServiceUser`（sudo 取 `SUDO_USER`，拒绝
  root / POSIX `--account root`）；`write()` 失败返回 `ok:false` 不再抛出，
  各平台写失败即停（含 Windows UTF-16 重写）；macOS 重装先 `bootout` 再
  `bootstrap`；root 安装 LaunchDaemon 在 bootstrap 前 `chown -R user stateDir`；
  `serviceControl` 探测 `gui/<uid>` 与 `system` 两个 launchd 域并发 sudo 提示。
- `src/cli.ts`：安装前解析 node 服务用户；`managedBy=service` 在
  installService 前写入（让 installer 的 chown 覆盖到），失败回滚旧值并把目录
  交还用户；`cmdRun` 只接受绝对路径 workspace。
- `src/core/policy.ts` + `src/core/service.ts`：`advertisedWorkspace` 展开 `~`
  后写进 caps.workspace；`CoreService.create` 与 `nodeCaps()` 两处都改（补丁
  只改了前者）。
- `src/runtime/rda.mjs`：`which(name, env)` 优先用执行端环境快照的
  PATH/PATHEXT；claude 后端与 recon 工具/agent 探测传 `this.env`。
- `src/registry/server.ts`：`register_rejected` 两条审计加 `peer`。
- `web/src/server.tsx`：`fmtAuditTime` 按本地时区显示审计时间。
- 测试：installers 16→24、policy 13→14、runtime_rda 18→19（win32 跳过 sh
  伪 claude），core-cluster caps workspace 断言按 `normalizePath` 比较。

### 验证

- Windows：**287 用例**（26 文件）全绿；三闸门 PASS。Linux（Ubuntu 20.04，
  Node 20.20.2）：**287 用例**全绿 + 三闸门 PASS；CSP 构建检查通过。
- 补丁作者提供的 macOS LaunchDaemon 真机验证未在本机独立复现（无 macOS 设备）。

## main follow-up (2026-12-20) — Skill v2 重写与契约守卫

> 记录见 `docs/DESIGN-V2.md` §19.9；规则见 `AGENTS.md` §9。

- `src/data/skills/cross-device-orchestrator/SKILL.md` 重写为 v2：9 个 MCP 工具
  （补 DAG/报告）、v2 节点/角色术语、`execution.executor` 准入、标准流程、
  plan 示例与步骤类型/判据、`operationId`/错误码处理、`remote_collect` 25 秒/
  `pending`、DAG/报告 diff、诚实命名与安全红线；去掉 RDA/6 工具/旧报告路径。
- `src/core/tools.ts` 导出 `MCP_TOOL_NAMES`；`tests/agents.test.ts` 新增技能契约
  测试：注册工具名与清单一致、SKILL.md 覆盖全部工具与关键语义、不含旧文案。
- `AGENTS.md` 新增 §9：工具契约、幂等/等待/错误语义、节点模型、报告路径、执行
  模式、安全规则变更时同一提交必须更新 SKILL.md，且 Skill 不重复 typed schema。
- 文档审计：DESIGN-V2 §9.2 分工说明与 §19.9、TEST-POLICY 必测项、README 开发
  说明、DEPLOYMENT 升级后重跑 `rao setup`、PRODUCT/DESIGN/HANDOVER 标注 v1 历史
  文档并指向当前 Skill 源文件。
- 验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **288 个用例**
  （26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

## main follow-up (2026-12-21, patch 0004) — MCP 流水线初始化

> 审查并合入补丁 `0004-mcp-pipelined-init.patch`；记录见 `docs/DESIGN-V2.md`
> §19.10。

- 确认：`src/mcp/bridge.ts` 并发转发每一行，宿主流水线写 `initialize` +
  `notifications/initialized` + `tools/list` 时后两条不带 `mcp-session-id` 到达
  core；core 对无 session 的任意 POST 都 `openSession()`，SDK 报
  `Bad Request: Server not initialized` 并写 `mcp session error` 告警。
- `bridge.ts`：增加 `startChain`，session 建立前串行转发；gate 在该行响应完全
  写出（或错误退出）后释放（比补丁的收到响应头即释放更严格，确保 initialize
  响应与协商协议版本先写出）；session 建立后恢复并发。
- `core/mcp.ts`：无 session POST 先按 `httpBodyMax` 解析 body，仅 `initialize`
  （或 batch 含 initialize）才建 session，并把已解析 body 传给
  `transport.handleRequest(req, res, body)`；其他返回 400
  `Mcp-Session-Id header is required (initialize first)`，不建 transport、不产生
  告警；body 过大/非法保持 413/400 错误码。
- 测试：`tests/core-mcp.test.ts` 新增 2 例（无 session 非 initialize 400 且无
  session/告警；流水线三条消息按序成功返回 9 工具、无 `Server not initialized`）。
- 未改 MCP 工具契约/语义，Skill 无需更新（AGENTS.md §9）。
- 验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **290 个用例**
  （26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

## main follow-up (2026-12-22, patch 0005) — Agent MCP 条目与桥会话重建

> 审查并合入补丁 `0005-agent-entry-and-bridge-reinit.patch`；记录见
> `docs/DESIGN-V2.md` §19.11。

- **ZCode 严格校验条目**：`mcpEntry()` 去掉 `_note`/`_raoVersion`/`ENTRY_NOTE`，
  只写 `{type:"stdio", command, args}`；旧条目会被 ZCode 整条丢弃
  (`config_mcp_server_invalid`)，升级后需重跑 `rao setup`。测试断言键集合仅
  `args/command/type` 且 `type:"stdio"`。
- **core 重启后的桥会话**：`Bridge` 在 404 且请求带旧 session 时 single-flight
  `reinitialize()`（不带旧 session 头，解析新 session id/protocol，补发内部
  `notifications/initialized`）并重试原请求一次；宿主再次 `initialize` 时先
  `endSession()` + 清 `protocol`；成功日志写 stderr。
- 测试：`tests/core-mcp.test.ts` 新增 2 例（模拟 core 丢全部 session 后同一桥
  透明重建并返回 9 工具；宿主同会话 re-initialize 后 sessionCount=1）。
- 未改 MCP 工具契约/语义，Skill 无需更新。
- 验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **293 个用例**
  （26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过。

## milestone v2.1.0 (2026-12-22)

- 分支 `release/v2.1.0`（从 `main` @ `8af17f4` 拉出），版本号统一升为
  **2.1.0**（`src/version.ts`、`package.json`、`package-lock.json`、README、
  DEPLOYMENT），annotated tag `v2.1.0`（见 `docs/DESIGN-V2.md` §19.12）。
- 盘点包含 v2.0.0 + P1–P3 与全部后续修复/补丁 0003–0005、Skill v2 与契约守卫。
- 本地验证：Windows 与 Linux 均 293 用例 + 三闸门全 PASS，CSP 构建检查通过。

## patch 0006 (2026-12-24)

- **Windows `agent: "claude"` spawn EINVAL**：npm 安装的 `claude` 在 Windows 上
  是 `claude.cmd` shim，Node 18.20/20.12+（CVE-2024-27980）拒绝无 shell 直接
  spawn `.cmd/.bat`，导致 executor 选到 `claude.cmd` 即失败。修复按补丁合入 `main`：
  - `src/runtime/rda.mjs`：新增 `nativeClaudeTarget()`（`.cmd/.bat` 同目录
    `node_modules/@anthropic-ai/claude-code/bin/claude.exe` 存在则优先改用原生
    exe）与 `quoteWindowsArg()`（MSVCRT 引号/反斜杠转义）；Windows 候选表补
    `%APPDATA%\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`（优先取 `this.env.APPDATA`）与
    `~/.local/bin/claude.exe`；仍只有 `.cmd/.bat` 时经 `ComSpec`/`cmd.exe
    /d /s /c` + `windowsVerbatimArguments` 启动，保留 stdin=ignore、
    windowsHide 与进程树回收，POSIX 路径不变。
  - 测试：`tests/runtime_rda.test.ts` 新增 3 例——`nativeClaudeTarget` 解析、
    `quoteWindowsArg` 转义，以及 Windows-only 集成用例（假 `claude.cmd` 无原生
    exe 时经 cmd.exe 兜底输出 `cmd-fallback-ok`；非 win32 跳过）。
  - MCP 工具契约与 Skill 未变（AGENTS.md §9 无需更新）。
- 验证：Windows 与 Linux（Ubuntu 20.04，Node 20.20.2）均为 **296 个用例**
  （26 文件）全绿，三个进程闸门全部 PASS，CSP 构建检查通过；版本号保持 2.1.0，
  不动 `v2.1.0` tag。

## release v2.1.1 (2026-12-24)

- 补丁版本：版本号统一升为 **2.1.1**（`src/version.ts`、`package.json`、
  `package-lock.json`、README、DEPLOYMENT），annotated tag `v2.1.1`（见
  `docs/DESIGN-V2.md` §19.14）。
- 包含补丁 0006（Windows `claude.cmd` 启动修复）及文档/不变量记录；接口无变。
- 验证：Windows 与 Linux 均 296 用例 + 三闸门全 PASS，CSP 构建检查通过。
