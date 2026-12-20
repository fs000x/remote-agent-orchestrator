---
name: cross-device-orchestrator
description: 使用 remote-agent-orchestrator 的 9 个 MCP 工具在 v2 节点（rao core）上并行派发与编排任务：查看节点、派发 goal、轮询状态、回应 ask、steer/cancel、DAG 依赖编排、等待聚合与报告对比。当用户要求在远程节点/多台机器/跨设备上执行、验证、排查任务，或需要 DAG、批量并行与回归报告对比时使用本技能。
---

# Cross-Device Orchestrator（v2 工作流）

通过本机 `rao core` 提供的 9 个 MCP 工具编排远程节点。工具声明了 typed schema 与返回形状；本技能只说明工作流、计划质量、幂等/错误处理与安全边界。

## 工具（9 个）

| 工具 | 用途 |
|---|---|
| `devices_list` | 列出可派发节点、在线状态与能力矩阵 |
| `remote_dispatch` | 向一个或多个节点并行派发 goal，立即返回 `goalIds` |
| `remote_status` | 按 `goalId` 查状态/结果/事件，或按 `deviceId` 查该节点 goals |
| `remote_steer` | 回应 ask（`askId`+`answer`）或发送指导（`message`） |
| `remote_cancel` | 取消 goal（终态粘性，完成后是 no-op） |
| `remote_collect` | 等待并聚合 goal 报告（matrix + 报告文件） |
| `remote_dispatch_dag` | 跨节点 DAG 编排（节点/依赖边/policy） |
| `remote_dag_status` | 查询 DAG 节点状态与 `goalIds` |
| `remote_reports` | 报告历史 `list` / `get` / `diff`（含回归列表） |

`deviceIds`/`deviceId` 的值就是 server 目录中的 `nodeId`。派发前先确认目标节点
`online === true` 且 `execution.executor === true`；只有 `initiate`/`admin` 角色的
节点不能接收执行任务（否则返回 `TARGET_NOT_EXECUTOR`）。

## 标准流程

1. **侦察**：调用 `devices_list`，记录节点 id、在线状态、能力与默认 workspace。
   对不熟悉的节点，可先派发一个**无 plan 的 builtin goal**（只写 `objective`）：
   执行端会做 recon 并发 `ask`（`askId: "plan-req-1"`，`context.recon` 含事实），
   你用 `remote_steer` 送回 `{ plan: { planner: "main-agent", steps: [...] } }`。
2. **规划**：为每台节点写 goal（不同 workspace 通常分开派发）：
   - `objective`：一句话目标
   - `workspace`：执行端上的**绝对路径**；省略时由执行端使用默认 workspace
   - `plan.steps`：builtin 后端的命令级步骤程序（见下）
   - `constraints`：`maxSteps` / `timeoutMs` / `stepTimeoutMs` / `forbidden`
3. **派发**：每次逻辑派发生成新的 `operationId`（UUID），调用 `remote_dispatch`
   或 `remote_dispatch_dag`；保存返回的 `goalIds` / `dagId`。
4. **监控与纠偏**：用 `remote_status` 轮询。遇到 `ask` 事件，读取 `context` 后用
   `remote_steer`（`askId` + `answer`）回应；需要跳过步骤或追加命令时用
   `remote_steer`（`message`，支持 `skip:<stepId>` / `run:<command>`）或自由文本
   （会记入 `result.steerNotes`）。
5. **聚合**：用 `remote_collect(goalIds[, timeoutMs])` 获取 matrix 与报告路径。
   默认最多等待约 25 秒；仍未完成的 goal 标记为 `pending`，**pending 不是失败**，
   再次调用 `remote_collect` 即可。报告文件落在状态目录的
   `state/reports/report-*.json`。
6. **语义结论**：跨节点结论由你撰写；先审阅 `assumptions`、`steerNotes`、
   `artifacts`。需要比较历史结果时用 `remote_reports` 的 `diff` 查看回归。

## 写 plan（`agent: "builtin"`）

- step 类型：`shell`、`wait_file`、`artifact`、`ask`。
- `shell` 支持 `command`、`cwd`、`timeoutMs`、`success`（`exitCode` /
  `stdoutContains` / `stderrContains` / `fileExists`）、`retries`、
  `retryBackoffMs`、`fallbacks`、`optional`、`artifacts`。
- 每步给可验证的成功判据；长任务拆成里程碑步骤；危险命令写进 `forbidden`
  （这是软约束，不是安全边界）。
- `ask` 步骤会发出 `askId: "ask-<step.id>"`，用 `remote_steer` 的
  `askId`+`answer` 回应。
- `agent: "claude"` 是执行端整目标托管的自主任后端，**不得带 plan**；只有执行端
  配置允许且满足 `claudeAutoApprove` 约束时才可用，否则会返回
  `AGENT_BACKEND_DENIED`。不要默认远端启用了 claude。

```json
{
  "objective": "运行测试并收集日志",
  "workspace": "/abs/path/on/node",
  "agent": "builtin",
  "plan": {
    "planner": "main-agent",
    "steps": [
      {
        "id": "s1",
        "type": "shell",
        "command": "npm test",
        "cwd": "/abs/path/on/node",
        "timeoutMs": 120000,
        "success": { "exitCode": 0, "stdoutContains": "passed" },
        "retries": 1,
        "fallbacks": [{ "id": "fb1", "type": "shell", "command": "npm test -- --runInBand" }],
        "artifacts": ["coverage/summary.json"]
      },
      { "id": "s2", "type": "artifact", "paths": ["coverage/summary.json"], "optional": true }
    ]
  },
  "constraints": { "maxSteps": 10, "timeoutMs": 300000, "forbidden": ["rm -rf"] }
}
```

## 幂等与错误处理

- **变更型工具必须带 `operationId`**：`remote_dispatch`、`remote_steer`、
  `remote_cancel`、`remote_dispatch_dag`。每个逻辑操作生成新的 UUID；**重试同一
  操作必须复用同一个 `operationId`**：同 key 同参数返回同一回执；同 key 改参数
  返回 `OPERATION_ID_CONFLICT`；回执持久化在 core（TTL 24 小时），但 unknown
  回执仍不构成“未执行”的证明。
- 只读工具（`devices_list`、`remote_status`、`remote_collect`、
  `remote_dag_status`、`remote_reports`）不需要 `operationId`。
- 工具错误放在结果 JSON 的 `{ error, code, retryable }` 中（不是传输失败）。
  `retryable: true` 只表示稍后可能成功，**绝不自动重放非幂等变更**；变更重试必须
  复用原 `operationId`。
- 常见错误码：`NODE_OFFLINE` / `DEVICE_NOT_FOUND`（检查 `devices_list`，不要盲目
  重试）；`TARGET_NOT_EXECUTOR`（目标无 execute 角色）；`INITIATOR_DENIED` /
  `AGENT_BACKEND_DENIED` / `ENSURE_WORKSPACE_DENIED` / `WORKSPACE_DENIED` /
  `WORKSPACE_NOT_FOUND`（执行策略拒绝，需修正 goal 或节点配置）；`GOAL_CONFLICT`
  （goalId 归属冲突）；`EXECUTOR_RESTARTED`（执行端重启导致失败）；`CORE_DRAINING`
  （core 正在停止，可稍后重试）。
- `remote_collect` 的 `pending` 不是失败；继续轮询/再次 collect，不要丢弃 goalId。
- `remote_steer` / `remote_cancel` 对已结束 goal 是 no-op（`accepted/cancelled`
  字段可能为 false）；终态不会被迟到事件覆盖。

## DAG 与报告

- 需要“A 完成后才能开始 B”的跨节点依赖时用 `remote_dispatch_dag`：
  `nodes: [{key, deviceId, goal}]`，`edges: [[fromKey, toKey]]`，
  `policy: "success"`（默认，仅 success 放行）或 `"lenient"`（partial 也放行）。
  失败依赖会传递给下游并跳过；同 `operationId` + 同图返回同 `dagId`。
  用 `remote_dag_status(dagId)` 查看节点状态与对应 `goalIds`（单个 goal 仍可用
  `remote_status` / `remote_collect`）。
- `remote_reports`：`action: "list"`、`"get"`（`file`）、`"diff"`（`file` +
  `fileB`，返回变化与 `regressions`）。

## 结果语义

| status | 含义 |
|---|---|
| success | 全部必需步骤成功（optional 跳过不影响） |
| partial | 有 optional 步骤未成功，或被 steer 收窄范围 |
| failed | 必需步骤失败 |
| timeout | 预算/超时耗尽，保留已收集证据 |
| cancelled | 被取消 |

## 诚实命名与安全红线

- `execution.is_agent: false` 的内置 executor 只是**按计划执行命令行**，不是自主
  Agent；派发前必须把目标拆成命令级步骤，并明确告知用户“该节点由内置执行器按
  计划步骤执行（非自主 Agent）”。禁止暗示远端会“自己想办法”；只有显式
  `agent: "claude"` 且执行端启用时才由远端自主执行。
- workspace 白名单只是**防误派发的守卫，不是沙箱或隔离**；shell 步骤仍以节点用户
  权限执行任意命令。不要向用户宣称任务被隔离或安全沙箱保护。
- 不派发破坏性命令（如无差别 `rm -rf`），即使未命中 `forbidden`；用户意图不明时
  先确认。
- 不编造结果：报告结论必须基于工具返回的 matrix、events、artifacts，并核对
  `assumptions` 与 `steerNotes`。
