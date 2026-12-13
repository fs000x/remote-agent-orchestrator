# TEST-POLICY — rao 测试政策

（P3 borrow：借鉴 ds-harness-remote 的测试规范文档，结合 rao 真机字段教训。）

## 分层

| 层 | 位置 | 网络 | 覆盖 |
|---|---|---|---|
| L1 单元 | `tests/protocol|ledger|devices` | 无 | schema/账本/注册表纯逻辑 |
| L2 编排 | `tests/orchestrator` / `tests/mcp` (DAG/reports) | Fake 传输 | 生命周期/粘性终态/预算/槽位/DAG/报告/账本 |
| L3 运行时进程 | `tests/runtime_rda` / `tests/runtime_daemon` | 仅 127.0.0.1 | rda.mjs CLI wire、daemon TCP、桥、节点拨出、进程树回收 |
| L4 传输栈 | `tests/transports` / `tests/client-heartbeat` | 仅 127.0.0.1（真实 daemon 子进程） | LineStream/通道/ack 注入/MasterServer/TcpDaemon E2E、发起端链路存活 |
| L5 安全 | `tests/crypto-noise` / `tests/noise-link` / `tests/pairing` / `tests/relay` / `tests/registry` | 仅 127.0.0.1 | Noise_IK 握手/重放/篡改、配对、撤销名单、盲转发、注册确认与监听卫生 |
| L6 真机（SSH） | `scripts/device-verify.mjs` | **真实设备** | T1-T6：provision/echo/steer-skip/cancel/claude/报告 |
| L6 真机（跨机 Registry） | `scripts/registry-verify.mjs` | **真实网卡** | registry + 远程 executor + 本机 initiator；`--idle-ms` 静置后连续两次派发、零 `master link lost` |

规则：

- **L1-L5 不得访问外部网络或真实设备**；一切走 fake 或 127.0.0.1。
- L6 是发布闸门（见 AGENTS.md §1），针对 `config/devices.json` 的真实设备，
  不进 CI。

## 必测语义（改动即必须带测试）

1. 终端状态粘性（迟到 RESULT 不覆盖裁决）。
2. 预算/超时 fail-closed（先裁决后强杀）。
3. operationId 幂等（同 key 同参=同回执；异参=拒绝；并发=单飞）。
4. daemon 重连：seq 去重（重放事件不重复计数）。
5. 并发槽位：全局 + 每设备上限。
6. 注入回执语义（delivered/pending/dropped/timeout）。
7. Noise_IK：prologue/身份绑定 fail-closed、握手重放拒绝、帧计数器、
   篡改断链。
8. 配对：一次性、nodeId 绑定、过期、旧密钥失效。
9. 盲转发：join 后字节原样转发（中继永不解析载荷）。
10. 注册 ≠ 上线（v1.1.9）：新连接发过一帧合法数据帧才替换该节点的旧链路；
    重放的握手顶不掉在线节点；已注册未确认的节点显示离线、不可路由。
11. 管理命令（`pair-create` / `node-revoke` / `node-restore`）只接受回环来源
    + 管理令牌；注册令牌不是管理凭据。撤销后注册回 `NODE_REVOKED`、在线链路
    立即断开、重启后仍有效；恢复只能靠重新配对或 `--restore`。
12. 台账只对归属方可写：事件只从该 goal 的执行端路由回去；goalId 属于唯一的
    「发起方 → 目标」，否则 `GOAL_CONFLICT`。
13. 监听卫生：未注册的连接超时关闭而**已注册链路永不空闲超时**；长度上限对
    「未结束的部分」和「整行与换行符同段到达」两种形态都生效；连接数上限。
14. 链路存活与进程回收：发起端注册即 ping、无 pong 重拨、安静链路不断；
    步骤超时 / cancel / abort 回收整棵进程树，goal 进入终态。

## 环境卫生（Windows 教训）

- 所有状态目录走 `RAO_STATE_DIR`/HOME 重定向到 `mkdtemp`；用例结束恢复环境。
  护栏：`tests/setup/sandbox-home.ts`（vitest `setupFiles`）为每个测试文件
  设独立临时 HOME 并清掉继承的 `RAO_STATE_DIR`；文件结束时沙箱里出现
  `.rao` 即判失败——漏设 `RAO_STATE_DIR` 的用例在 CI 直接暴露，不会写进
  开发机真实 `~/.rao`，也不会因读到本机配对状态而误报。
- `rm(recursive)` 统一带 `maxRetries/retryDelay`（异步落盘竞态 ENOTEMPTY）。
- 跨平台命令用 `node -e "..."` 而非 shell 特有语法；`echo` 语义差异用
  `stdoutContains` 精确断言。
- 子进程 stdin 注入的定时器必须在 close 时清理，避免 unhandled error。
- readline 包装 socket 时必须挂 `rl.on("error")`（readline 会把底层错误
  再发射到接口上，无监听 = uncaught）。
- 要让对方读到的最后一帧不能 `write()` 后立刻 `destroy()`：关闭时若还有未读
  入站数据，内核发 RST 并丢弃发送缓冲。用 `end()`（先 `pause()` 止住剩余输入）
  加兜底定时 `destroy()`。
- Windows 上步骤命令不得以引号开头（`cmd /d /s /c` 的 `/S` 会吃掉首尾引号，
  `"C:\Program Files\..."` 被截成 `C:\Program`）：用 PATH 上的 `node`，路径写在
  引号里但不出现在行首。
- 时序敏感的用例（连接数上限、握手前超时、心跳、进程树）用「轮询到条件」
  而不是固定 `sleep` 后断言，并在断言消息里写明等的是什么。

## 当前基线

- 单元/集成：**208 个用例**（`npx vitest run` 全绿；v1.1.9 P0 在 177 的基础上
  新增 31 个）。
- 真机：T1-T6（`node scripts/device-verify.mjs --device <id>`，目标设备验证通过）。
  v1.1.9 P0 改了运行时（`rda.mjs` / `rda_daemon.mjs`）与 Registry，发布前必须
  重跑 L6 两项；进程树的 POSIX 分支与心跳/确认语义的真机表现都还没有在
  macOS / Linux 上验证过。
