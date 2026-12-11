/**
 * 链路自愈回归（v1.1.5，对应跨机失效报告）：
 *  - 应用层心跳：pong 超时 → 判定链路死亡 → 自动重连（无需重启 daemon）
 *  - 主链路 status：registry 的 goalEvents 对账依赖它
 *  - 内核 keepalive 已设置（行为级无法直接断言，由心跳测试覆盖同类场景）
 *
 * 用 fake master（普通 TCP）驱动真实 rda_daemon.mjs 子进程；心跳周期通过
 * RAO_LINK_HEARTBEAT_MS / RAO_LINK_PONG_TIMEOUT_MS 缩短到毫秒级。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const DAEMON = fileURLToPath(new URL("../src/runtime/rda_daemon.mjs", import.meta.url));

interface FakeMaster {
  server: Server;
  port: number;
  registrations: number;
  pings: number;
  /** 收到注册后是否对 ping 回 pong */
  answerPing: boolean;
  received: any[];
  sendToDaemon: (obj: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startFakeMaster(opts: { answerPing?: boolean } = {}): Promise<FakeMaster> {
  const fm: FakeMaster = {
    server: createServer(), port: 0, registrations: 0, pings: 0,
    answerPing: opts.answerPing ?? true, received: [],
    sendToDaemon: () => { /* set per connection */ },
    close: async () => { fm.server.close(); },
  };
  fm.server.on("connection", (sock) => {
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\n");
    };
    fm.sendToDaemon = send;
    rl.on("line", (raw) => {
      const t = raw.trim();
      if (!t) return;
      let msg: any;
      try { msg = JSON.parse(t); } catch { return; }
      fm.received.push(msg);
      if (msg.cmd === "register") {
        fm.registrations++;
        send({
          type: "registered", nodeId: msg.nodeId ?? "hb-node",
          roles: ["execute"],
        });
        return;
      }
      if (msg.cmd === "ping") {
        fm.pings++;
        if (fm.answerPing) send({ type: "pong", ts: Date.now() });
      }
    });
  });
  await new Promise<void>((resolve) => fm.server.listen(0, "127.0.0.1", resolve));
  fm.port = (fm.server.address() as { port: number }).port;
  return fm;
}

function spawnDaemon(
  home: string,
  masterPort: number,
  env: Record<string, string>,
  token = "test-token",
): { child: ChildProcess; log: () => string } {
  const child = spawn(process.execPath, [
    DAEMON, "--home", home, "serve", "--port", "0",
    "--master", `127.0.0.1:${masterPort}`, "--token", token,
  ], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let buf = "";
  child.stdout.on("data", (c) => { buf += c; });
  child.stderr.on("data", (c) => { buf += c; });
  return { child, log: () => buf };
}

async function waitFor(
  pred: () => boolean, timeoutMs = 8000, label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timeout waiting for ${label}`);
}

let dir: string;
let savedStateDir: string | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-hb-"));
  // RegistryServer（下方 pong 用例）在 constructor/register 时读写 RAO_STATE_DIR：
  // master-token、nodes.json、nodes-noise.json。不重定向就会落进真实 ~/.rao
  // （AGENTS.md §8），且本机 hostname 已配对时 plain register 被拒 → 用例误报。
  savedStateDir = process.env.RAO_STATE_DIR;
  process.env.RAO_STATE_DIR = dir;
});

afterEach(async () => {
  if (savedStateDir === undefined) delete process.env.RAO_STATE_DIR;
  else process.env.RAO_STATE_DIR = savedStateDir;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("heartbeat against a real registry (pong path)", () => {
  it("stays connected beyond the pong timeout (no periodic reconnect)", async () => {
    const { RegistryServer } = await import("../src/registry/server.js");
    const reg = new RegistryServer({ port: 0 });
    const port = await reg.start(0);
    const { child, log } = spawnDaemon(dir, port, {
      RAO_LINK_HEARTBEAT_MS: "100",
      RAO_LINK_PONG_TIMEOUT_MS: "300",
    }, reg.enrollmentToken);
    try {
      await waitFor(() => /registered with master/.test(log()), 8000, "registration");
      // 跑 1.5s（= 5×pong 超时）：registry 回 pong，链路必须保持
      await new Promise((r) => setTimeout(r, 1500));
      expect(log()).not.toContain("master link lost");
      expect(log()).not.toContain("heartbeat timeout");
      expect(reg.directory().length).toBeGreaterThan(0);
    } finally {
      child.kill();
      reg.stop();
    }
  }, 20000);
});

describe("master link self-healing", () => {
  it("heartbeat timeout triggers reconnect without manual restart", async () => {
    const fm = await startFakeMaster({ answerPing: false }); // 不回 pong
    const { child, log } = spawnDaemon(dir, fm.port, {
      RAO_LINK_HEARTBEAT_MS: "150",
      RAO_LINK_PONG_TIMEOUT_MS: "400",
    });
    try {
      await waitFor(() => fm.registrations >= 1, 8000, "first registration");
      await waitFor(() => fm.pings >= 1, 8000, "first ping");
      // pong 超时：daemon 必须自行判定链路死亡并重连
      await waitFor(
        () => /heartbeat timeout/.test(log()),
        8000,
        "heartbeat timeout log",
      );
      await waitFor(
        () => fm.registrations >= 2,
        10000,
        "reconnect after heartbeat timeout",
      );
    } finally {
      child.kill();
      await fm.close();
    }
  }, 30000);

  it("answers status over the master link (goal_snapshot for reconciliation)", async () => {
    const fm = await startFakeMaster({ answerPing: true });
    const { child, log } = spawnDaemon(dir, fm.port, {
      RAO_LINK_HEARTBEAT_MS: "10000",
      RAO_LINK_PONG_TIMEOUT_MS: "20000",
    });
    try {
      await waitFor(() => fm.registrations >= 1, 8000, "registration");
      const goal = {
        protocol: "rao/1", goalId: "hb-goal-1", deviceId: "hb-node",
        objective: "status over master link",
        plan: { planner: "main-agent", steps: [
          { id: "s1", type: "shell", command: "echo hb-ok" },
        ] },
      };
      fm.sendToDaemon({ cmd: "goal", goal });
      await waitFor(
        () => fm.received.some((m) => m.type === "event" && m.event?.kind === "result"),
        10000,
        "result event",
      );
      fm.sendToDaemon({ cmd: "status", goalId: "hb-goal-1" });
      await waitFor(
        () => fm.received.some((m) => m.type === "goal_snapshot" && m.goalId === "hb-goal-1"),
        8000,
        "goal_snapshot",
      );
      const snap = fm.received.find(
        (m) => m.type === "goal_snapshot" && m.goalId === "hb-goal-1");
      expect(snap.status).toBe("success");
      expect(Array.isArray(snap.events)).toBe(true);
      expect(snap.events.length).toBeGreaterThan(0);
      expect(log()).toContain("registered with master");
    } finally {
      child.kill();
      await fm.close();
    }
  }, 30000);
});
