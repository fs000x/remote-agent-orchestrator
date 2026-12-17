/**
 * Registry routing E2E (flat mode, v1.1):
 *  - role enforcement (execute default, initiate requires pairing)
 *  - route-goal/steer/cancel/status/attach through real sockets
 *  - ledger denials (NODE_OFFLINE / TARGET_NOT_EXECUTOR / ROLE_DENIED /
 *    CYCLE_DETECTED)
 *  - registry node overlay → honest execution matrix
 *  - orchestrator-level dispatch → collect through RegistryTransport
 *  - v1.1.9 hardening: ledger routing/ownership, confirm-before-replace,
 *    pre-auth timeout, line limits, connection caps
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MultiTransport, RegistryServer, RegistryTransport,
} from "../src/registry/server.js";
import { RegistryClient } from "../src/registry/client.js";
import { DeviceRegistry } from "../src/devices.js";
import { Orchestrator } from "../src/orchestrator.js";
import { LIMITS } from "../src/protocol.js";
import { x25519Generate } from "../src/runtime/noise.mjs";

let dir: string;
let registry: RegistryServer;
let port: number;
let token: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-registry-"));
  process.env.RAO_STATE_DIR = dir;
  registry = new RegistryServer({ port: 0, noiseStatic: x25519Generate() });
  port = await registry.start(0);
  token = registry.enrollmentToken;
});

afterEach(async () => {
  registry.stop();
  delete process.env.RAO_STATE_DIR;
  await rm(dir, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 100,
  });
});

/* ---------------- helpers ---------------- */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(
  pred: () => boolean, timeoutMs = 5000, what = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred() && Date.now() < deadline) await sleep(25);
  expect(pred(), what).toBe(true);
}

/** the registry counts a node as online only once its link is confirmed */
function waitOnline(nodeId: string, timeoutMs = 8000): Promise<void> {
  return waitUntil(() => registry.nodeAlive(nodeId), timeoutMs, `${nodeId} online`);
}

function oneShot(port: number, msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("error", () => { /* unresolved: caller sees a timeout */ });
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    setTimeout(() => resolve(null), 4000);
  });
}

/** bare TCP peer: collects JSON lines, notices close */
function rawPeer(p: number): { sock: Socket; lines: any[]; closed: Promise<void> } {
  const sock = connect({ host: "127.0.0.1", port: p });
  const lines: any[] = [];
  sock.on("error", () => { /* expected when the server hangs up */ });
  const closed = new Promise<void>((res) => sock.on("close", () => res()));
  let buf = "";
  sock.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try { lines.push(JSON.parse(line)); } catch { /* partial */ }
    }
  });
  return { sock, lines, closed };
}

interface ScriptedNode {
  nodeId: string;
  lines: any[];
  receivedGoals: any[];
  receivedInjects: any[];
  closed: boolean;
  send: (obj: Record<string, unknown>) => void;
  destroy: () => void;
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
}

/** plain-register executor node; per-goal behavior driven by `onFrame`.
 *  By default it sends a ping right after `registered` — a registered
 *  connection is only live once it has carried a frame (v1.1.9). */
function scriptNode(
  port: number,
  nodeId: string,
  tok: string,
  roles: string[],
  onFrame: (frame: any, send: (obj: Record<string, unknown>) => void) => void,
  opts: { confirm?: boolean } = {},
): ScriptedNode {
  const sock = connect({ host: "127.0.0.1", port });
  const lines: any[] = [];
  const node: ScriptedNode = {
    nodeId,
    lines,
    receivedGoals: [],
    receivedInjects: [],
    closed: false,
    send: (obj) => sock.write(JSON.stringify(obj) + "\n"),
    destroy: () => sock.destroy(),
    waitFor: (pred, timeoutMs = 10000) => {
      const deadline = Date.now() + timeoutMs;
      return new Promise((resolve, reject) => {
        const iv = setInterval(() => {
          const found = lines.find(pred);
          if (found) { clearInterval(iv); resolve(found); }
          else if (Date.now() > deadline) {
            clearInterval(iv);
            reject(new Error(`waitFor timeout on ${nodeId}`));
          }
        }, 25);
      });
    },
  };
  const rl = createInterface({ input: sock, terminal: false });
  rl.on("error", () => {});
  rl.on("line", (raw) => {
    const t = raw.trim();
    if (!t) return;
    let m: any;
    try { m = JSON.parse(t); } catch { return; }
    lines.push(m);
    if (m.type === "registered" && opts.confirm !== false) node.send({ cmd: "ping" });
    if (m.cmd === "goal") node.receivedGoals.push(m);
    if (m.cmd === "inject") node.receivedInjects.push(m);
    onFrame(m, node.send);
  });
  sock.on("error", () => { /* server may hang up on oversized input */ });
  sock.on("close", () => { node.closed = true; });
  sock.on("connect", () => {
    sock.write(JSON.stringify({
      cmd: "register", nodeId, token: tok, roles,
    }) + "\n");
  });
  return node;
}

function mkExecutor(port: number, nodeId: string, tok: string): ScriptedNode {
  return scriptNode(port, nodeId, tok, ["execute"], (m, send) => {
    if (m.cmd === "goal") {
      const gid = m.goal.goalId;
      send({ type: "goal_accepted", goalId: gid });
      send({ type: "event", goalId: gid, event: evt(gid, "started"), seq: 1 });
      send({ type: "event", goalId: gid, event: evt(gid, "progress", { phase: "running" }), seq: 2 });
      send({
        type: "event", goalId: gid,
        event: {
          protocol: "rao/1", kind: "result", goalId: gid, ts: Date.now(),
          data: {
            status: "success", summary: "executor done",
            steps: [], artifacts: [], assumptions: [], steerNotes: [],
            metrics: { stepAttempts: 1, retries: 0, durationMs: 5 },
          },
        },
        seq: 3,
      });
      send({ type: "goal_status", goalId: gid, status: "success", exit: 0 });
    } else if (m.cmd === "inject") {
      send({
        type: "receipt", goalId: m.goalId, ack: m.ack, queued: "delivered",
      });
    } else if (m.cmd === "status") {
      send({
        type: "goal_snapshot", goalId: m.goalId, status: "success",
        exit: 0, events: [evt(m.goalId, "started")],
      });
    } else if (m.cmd === "attach") {
      send({ type: "attached", goalId: m.goalId, status: "running" });
      send({ type: "event", goalId: m.goalId, event: evt(m.goalId, "started"), seq: 1 });
      send({ type: "goal_status", goalId: m.goalId, status: "success", exit: 0 });
    }
  });
}

function evt(goalId: string, kind: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return { protocol: "rao/1", kind, goalId, ts: Date.now(), data };
}

/** paired INITIATOR node backed by the real RegistryClient */
async function mkInitiator(nodeId: string): Promise<RegistryClient> {
  const deviceKey = x25519Generate();
  // pair-create is an admin one-shot: loopback + the admin token
  const pc = await oneShot(port, {
    cmd: "pair-create", adminToken: registry.adminToken, nodeId,
    roles: ["initiate"],
  });
  const paired = await oneShot(port, {
    cmd: "pair", code: pc.code, nodeId, noisePub: deviceKey.pub.toString("base64"),
  });
  const client = new RegistryClient({
    endpoint: `127.0.0.1:${port}`,
    nodeId,
    token: paired.enrollmentToken,
    noiseKey: {
      priv: deviceKey.priv.toString("base64"),
      pub: deviceKey.pub.toString("base64"),
      masterPub: paired.masterNoisePub,
      roles: paired.roles,
    },
  });
  client.start();
  const deadline = Date.now() + 8000;
  while (!client.linkAlive() && Date.now() < deadline) {
    await sleep(50);
  }
  return client;
}

function mkGoal(goalId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "rao/1",
    goalId,
    deviceId: "node-exec",
    objective: "registry e2e",
    agent: "builtin",
    constraints: { timeoutMs: 15000 },
    plan: {
      planner: "main-agent",
      steps: [{ id: "s1", type: "shell", command: "echo hi" }],
    },
    ...extra,
  };
}

/* ---------------- role enforcement ---------------- */

describe("registry: role enforcement", () => {
  it("plain register defaults to execute; self-claimed initiate rejected; paired nodeId hijack rejected", async () => {
    // default roles from the registered reply
    const exec = scriptNode(port, "node-exec", token, ["execute"], () => {});
    const reg = await exec.waitFor((m) => m.type === "registered");
    expect(reg.roles).toEqual(["execute"]);

    // claiming initiate without pairing → rejected
    const liar = scriptNode(port, "node-liar", token, ["initiate"], () => {});
    const err = await liar.waitFor((m) => m.type === "error");
    expect(err.message).toContain("initiate role requires a paired identity");
    liar.destroy();

    // plain registration onto a PAIRED nodeId → identity-theft rejection
    const deviceKey = x25519Generate();
    const pc = await oneShot(port, {
      cmd: "pair-create", adminToken: registry.adminToken, nodeId: "node-paired",
      roles: ["execute"],
    });
    await oneShot(port, {
      cmd: "pair", code: pc.code, nodeId: "node-paired",
      noisePub: deviceKey.pub.toString("base64"),
    });
    const thief = scriptNode(port, "node-paired", token, ["execute"], () => {});
    const err2 = await thief.waitFor((m) => m.type === "error");
    expect(err2.message).toContain("paired noise identity");
    thief.destroy();

    exec.destroy();
  }, 15000);
});

/* ---------------- routing E2E ---------------- */

describe("registry: routing E2E", () => {
  it("route-goal → executor completes → events/results routed back to the initiator", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    const initiator = await mkInitiator("node-init");

    const ch = initiator.openChannel("g-e2e");
    const ack = await initiator.routeGoal("node-exec", mkGoal("g-e2e"), "g-e2e");
    expect(ack.accepted).toBe(true);
    await ch.waitExit(10_000);
    expect(ch.status).toBe("success");
    // events routed back with daemon seqs intact
    expect(ch.events.map((e) => e.kind)).toEqual(["started", "progress", "result"]);
    expect(ch.event_seqs).toEqual([1, 2, 3]);

    // steer through the registry → delivered receipt
    const ok = await initiator.routeSteer("node-exec", "g-e2e", {
      type: "steer", message: "skip:s1",
    });
    expect(ok).toBe(true);
    // executor actually received the inject
    await executor.waitFor((m) => m.cmd === "inject");

    ch.close();
    executor.destroy();
    initiator.stop();
  }, 20000);

  it("route-attach replays buffered events (resume path)", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    const initiator = await mkInitiator("node-init");

    const ack = await initiator.routeGoal("node-exec", mkGoal("g-resume"), "g-resume");
    expect(ack.accepted).toBe(true);
    const ch = initiator.openChannel("g-resume");
    await initiator.routeAttach("node-exec", "g-resume");
    // executor's attach replay (attached + started + goal_status) arrives
    await ch.waitExit(8000);
    expect(ch.status).toBe("success");
    expect(ch.events.some((e) => e.kind === "started")).toBe(true);

    ch.close();
    executor.destroy();
    initiator.stop();
  }, 20000);

  it("orchestrator-level dispatch → collect through RegistryTransport", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    const initiator = await mkInitiator("node-init");

    const registry = new DeviceRegistry(join(dir, "devices.json"), {
      mergeNodes: false,
    });
    await registry.reload();
    registry.setRegistryNodes([
      {
        id: "node-exec",
        transport: "node",
        source: "registry",
        execution: { executor: true, is_agent: false },
      },
    ]);
    const orch = new Orchestrator({
      registry,
      transport: new MultiTransport(
        new (class {
          async openSession(): Promise<never> {
            throw new Error("ssh stub");
          }
        })() as never,
        new RegistryTransport(initiator),
      ),
      runsDir: join(dir, "runs"),
      maxConcurrentGoals: 3,
    });
    const [d] = orch.dispatch(["node-exec"], mkGoal(`g-orch-${Date.now()}`));
    const report = await orch.collect([d.goalId], 15000);
    expect(report.successCount).toBe(1);
    expect((report.matrix[0] as Record<string, unknown>).summary).toBe("executor done");

    initiator.stop();
    executor.destroy();
  }, 25000);
});

/* ---------------- ledger denials ---------------- */

describe("registry: ledger denials", () => {
  it("NODE_OFFLINE for unknown target; TARGET_NOT_EXECUTOR for non-execute target", async () => {
    const initiator = await mkInitiator("node-init");
    const ack1 = await initiator.routeGoal("ghost", mkGoal("g-1"), "g-1");
    expect(ack1.accepted).toBe(false);
    expect(ack1.code).toBe("NODE_OFFLINE");

    // a node WITHOUT the execute role as target
    const pureInitiator = scriptNode(port, "node-pure", token, ["initiate"], () => {});
    await pureInitiator.waitFor((m) => m.type === "error"); // plain+initiate → rejected; skip
    pureInitiator.destroy();
    const ack2 = await initiator.routeGoal("node-init", mkGoal("g-2"), "g-2");
    expect(ack2.accepted).toBe(false);
    expect(ack2.code).toBe("TARGET_NOT_EXECUTOR"); // self (initiate-only) as target
    initiator.stop();
  }, 20000);

  it("route-goal from a node without initiate → ROLE_DENIED", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    // executor node itself tries to dispatch (plain socket, execute role)
    executor.send({
      cmd: "route-goal", target: "node-exec",
      goal: mkGoal("g-3"), routeAckId: "rg-test",
    });
    const ack = await executor.waitFor(
      (m) => m.type === "route-ack" && m.routeAckId === "rg-test");
    expect(ack.accepted).toBe(false);
    expect(ack.code).toBe("ROLE_DENIED");
    executor.destroy();
  }, 15000);

  it("list-nodes from an execute-only node → ROLE_DENIED (no directory leak)", async () => {
    const executor = mkExecutor(port, "node-exec-list", token);
    await waitOnline("node-exec-list");
    executor.send({ cmd: "list-nodes", routeAckId: "ln-denied" });
    const ack = await executor.waitFor(
      (m) => m.type === "route-ack" && m.routeAckId === "ln-denied");
    expect(ack).toMatchObject({ accepted: false, code: "ROLE_DENIED" });
    expect(executor.lines.some((m) => m.type === "node-list")).toBe(false);
    executor.destroy();
  }, 15000);

  it("CYCLE_DETECTED when the target is already in provenance", async () => {
    const initiator = await mkInitiator("node-init");
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    // craft a goal whose provenance already contains the target
    const goal = mkGoal("g-cycle", { provenance: ["node-exec"], hopBudget: 2 });
    const ch = initiator.openChannel("g-cycle");
    const ack = await initiator.routeGoal("node-exec", goal, "g-cycle");
    expect(ack.accepted).toBe(false);
    expect(ack.code).toBe("CYCLE_DETECTED");
    ch.close();
    executor.destroy();
    initiator.stop();
  }, 20000);

  it("route-steer from a non-initiator of record → denied", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    const initA = await mkInitiator("node-init");
    const ack = await initA.routeGoal("node-exec", mkGoal("g-4"), "g-4");
    expect(ack.accepted).toBe(true);

    // second initiator pairs; it did NOT dispatch g-4
    const initB = await mkInitiator("node-init-b");
    const okB = await initB.routeSteer("node-exec", "g-4", {
      type: "steer", message: "hi",
    });
    expect(okB).toBe(false); // not the goal's initiator of record

    // the initiator of record can steer
    const okA = await initA.routeSteer("node-exec", "g-4", {
      type: "steer", message: "hi",
    });
    expect(okA).toBe(true);

    initA.stop();
    initB.stop();
    executor.destroy();
  }, 25000);
});

/* ---------------- directory overlay ---------------- */

describe("registry: node directory → device overlay", () => {
  it("listNodes → setRegistryNodes → honest execution matrix", async () => {
    const executor = mkExecutor(port, "node-exec", token);
    await waitOnline("node-exec");
    const initiator = await mkInitiator("node-init");

    const nodes = await initiator.listNodes();
    const execInfo = nodes.find((n) => n.nodeId === "node-exec");
    expect(execInfo?.roles).toEqual(["execute"]);
    expect(execInfo?.online).toBe(true);

    const reg = new DeviceRegistry(join(dir, "devices.json"), { mergeNodes: false });
    await reg.reload();
    const { registryNodeToRecord } = await import("../src/mcp/server.js");
    reg.setRegistryNodes(nodes.filter((n) => n.nodeId !== "node-init").map(registryNodeToRecord));
    const rec = reg.require("node-exec");
    expect(rec.execution).toMatchObject({
      executor: true,
      initiator: false,
      is_agent: false,
    });
    executor.destroy();
    initiator.stop();
  }, 20000);
});

/* ---------------- v1.1.9 hardening ---------------- */

describe("registry: ledger is only writable by the goal's own parties", () => {
  it("frames for a goal are only routed back from that goal's executor", async () => {
    const executor = scriptNode(port, "node-exec", token, ["execute"], () => {});
    const mallory = scriptNode(port, "node-mallory", token, ["execute"], () => {});
    await Promise.all([waitOnline("node-exec"), waitOnline("node-mallory")]);
    const initiator = await mkInitiator("node-init");
    const ch = initiator.openChannel("g-hijack");
    const ack = await initiator.routeGoal("node-exec", mkGoal("g-hijack"), "g-hijack");
    expect(ack.accepted).toBe(true);
    await executor.waitFor((m) => m.cmd === "goal");

    // another executor forges a result for a goal it does not run
    mallory.send({ type: "event", goalId: "g-hijack", event: evt("g-hijack", "result", { forged: true }), seq: 1 });
    mallory.send({ type: "goal_status", goalId: "g-hijack", status: "success", exit: 0 });
    await sleep(300);
    expect(ch.events).toHaveLength(0);
    expect(ch.status).toBeNull();

    // the real executor's frame still arrives
    executor.send({ type: "event", goalId: "g-hijack", event: evt("g-hijack", "started"), seq: 1 });
    await waitUntil(() => ch.events.length === 1, 3000, "executor event routed");
    expect(ch.events[0]!.kind).toBe("started");

    ch.close();
    initiator.stop();
    executor.destroy();
    mallory.destroy();
  }, 20000);

  it("a goalId belongs to one initiator → target pair (GOAL_CONFLICT otherwise)", async () => {
    const execA = mkExecutor(port, "node-exec", token);
    const execB = mkExecutor(port, "node-exec-b", token);
    await Promise.all([waitOnline("node-exec"), waitOnline("node-exec-b")]);
    const initA = await mkInitiator("node-init");
    const initB = await mkInitiator("node-init-b");

    const chA = initA.openChannel("g-owned");
    const chB = initB.openChannel("g-owned");
    expect((await initA.routeGoal("node-exec", mkGoal("g-owned"), "g-owned")).accepted).toBe(true);

    // another initiator cannot take the goalId over (the ledger entry would be
    // overwritten and the original initiator would lose its events)
    const steal = await initB.routeGoal("node-exec", mkGoal("g-owned"), "g-owned");
    expect(steal.accepted).toBe(false);
    expect(steal.code).toBe("GOAL_CONFLICT");
    // neither can the owner move it to another target
    const retarget = await initA.routeGoal("node-exec-b", mkGoal("g-owned"), "g-owned");
    expect(retarget.accepted).toBe(false);
    expect(retarget.code).toBe("GOAL_CONFLICT");

    // the owning pair may re-dispatch the same goalId
    const again = await initA.routeGoal("node-exec", mkGoal("g-owned"), "g-owned");
    expect(again.accepted).toBe(true);
    await chA.waitExit(5000);
    expect(chA.status).toBe("success");
    expect(chB.events).toHaveLength(0);

    chA.close();
    chB.close();
    initA.stop();
    initB.stop();
    execA.destroy();
    execB.destroy();
  }, 25000);
});

describe("registry: register ≠ online (confirm before replace)", () => {
  it("a second registration of a live nodeId does not take its link over", async () => {
    const live = scriptNode(port, "node-exec", token, ["execute"], () => {});
    await waitOnline("node-exec");

    // registered, but never sends a frame: stays pending
    const ghost = scriptNode(port, "node-exec", token, ["execute"], () => {}, { confirm: false });
    await ghost.waitFor((m) => m.type === "registered");
    await sleep(200);
    expect(registry.nodeAlive("node-exec")).toBe(true);
    expect(live.closed).toBe(false);

    // traffic still goes to the live link, not to the pending one
    const initiator = await mkInitiator("node-init");
    expect((await initiator.routeGoal("node-exec", mkGoal("g-ghost"), "g-ghost")).accepted).toBe(true);
    await live.waitFor((m) => m.cmd === "goal");
    expect(ghost.lines.some((m) => m.cmd === "goal")).toBe(false);

    initiator.stop();
    live.destroy();
    ghost.destroy();
  }, 20000);

  it("a registered-but-silent node is offline until its first frame; a confirmed reconnect replaces the old link", async () => {
    const initiator = await mkInitiator("node-init");

    const late = scriptNode(port, "node-late", token, ["execute"], () => {}, { confirm: false });
    await late.waitFor((m) => m.type === "registered");
    await sleep(200);
    // listed in the directory, but not routable
    const entry = registry.directory().find((n) => n.nodeId === "node-late");
    expect(entry?.online).toBe(false);
    expect(registry.nodeAlive("node-late")).toBe(false);
    const off = await initiator.routeGoal("node-late", mkGoal("g-late"), "g-late");
    expect(off.accepted).toBe(false);
    expect(off.code).toBe("NODE_OFFLINE");

    // its first data frame is the confirmation
    late.send({ cmd: "ping" });
    await waitOnline("node-late");
    await late.waitFor((m) => m.type === "pong");

    // a new confirmed connection takes over; the previous link is closed
    const fresh = scriptNode(port, "node-late", token, ["execute"], () => {});
    await waitOnline("node-late");
    await waitUntil(() => late.closed, 3000, "previous link closed");
    expect(fresh.closed).toBe(false);
    expect(registry.nodeAlive("node-late")).toBe(true);

    initiator.stop();
    fresh.destroy();
  }, 20000);
});

describe("registry: pre-registration hygiene", () => {
  it("a connection that never registers is closed; a registered idle link is never timed out", async () => {
    registry.stop();
    registry = new RegistryServer({
      port: 0, noiseStatic: x25519Generate(), preAuthTimeoutMs: 250,
    });
    port = await registry.start(0);

    // silent connection: closed by the one-shot pre-auth guard
    const silent = rawPeer(port);
    const t0 = Date.now();
    await waitUntil(() => silent.sock.destroyed, 3000, "silent connection closed");
    expect(Date.now() - t0).toBeLessThan(2500);

    // a partial line is not a register either
    const partial = rawPeer(port);
    partial.sock.write('{"cmd":"regi');
    await waitUntil(() => partial.sock.destroyed, 2000, "partial-line connection closed");

    // a registered + confirmed link outlives the guard many times over
    const node = scriptNode(port, "node-idle", token, ["execute"], () => {});
    await waitOnline("node-idle");
    await sleep(1000);
    expect(node.closed).toBe(false);
    expect(registry.nodeAlive("node-idle")).toBe(true);
    node.destroy();
  }, 15000);

  it("a one-shot that hangs up is not reported as a pre-auth timeout later", async () => {
    registry.stop();
    registry = new RegistryServer({
      port: 0, noiseStatic: x25519Generate(), preAuthTimeoutMs: 200,
    });
    port = await registry.start(0);
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((m?: unknown) => {
      logged.push(String(m));
    });
    try {
      const pc = await oneShot(port, {
        cmd: "pair-create", adminToken: registry.adminToken, nodeId: "node-os",
      });
      expect(pc?.type).toBe("pair-code");
      // well past the guard: the closed connection must not be logged
      await sleep(600);
      expect(logged.filter((m) => m.includes("no register"))).toEqual([]);
      // while a connection that really never registered still is
      const silent = rawPeer(port);
      await waitUntil(() => silent.sock.destroyed, 2000, "silent connection closed");
      expect(logged.filter((m) => m.includes("no register"))).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  }, 15000);

  it("lines are capped: 32 KiB before register, 1 MiB after (FRAME_TOO_LARGE)", async () => {
    // one oversized line before register
    const big = rawPeer(port);
    big.sock.write(JSON.stringify({
      cmd: "register", nodeId: "x", token, pad: "x".repeat(LIMITS.preAuthLineMax + 4096),
    }) + "\n");
    await waitUntil(() => big.lines.length > 0, 3000, "oversized pre-auth line answered");
    expect(big.lines[0]).toMatchObject({ type: "error", code: "FRAME_TOO_LARGE" });
    await waitUntil(() => big.sock.destroyed, 3000, "oversized pre-auth connection closed");

    // a line with no newline at all: the unfinished line is capped too
    const drip = rawPeer(port);
    const chunk = "x".repeat(8192);
    for (let i = 0; i < 8; i++) drip.sock.write(chunk); // 64 KiB, no newline
    await waitUntil(() => drip.lines.length > 0, 3000, "drip answered");
    expect(drip.lines[0]).toMatchObject({ type: "error", code: "FRAME_TOO_LARGE" });
    await waitUntil(() => drip.sock.destroyed, 3000, "drip connection closed");

    // a confirmed link carries far more than the pre-auth cap
    const node = scriptNode(port, "node-big", token, ["execute"], () => {});
    await waitOnline("node-big");
    node.send({ cmd: "ping", pad: "y".repeat(200 * 1024) });
    const pong = await node.waitFor((m) => m.type === "pong");
    expect(pong.type).toBe("pong");
    expect(node.closed).toBe(false);

    // but not more than the post-auth cap
    node.send({ cmd: "ping", pad: "z".repeat(LIMITS.lineMax + 64 * 1024) });
    const err = await node.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "FRAME_TOO_LARGE" });
    await waitUntil(() => node.closed, 4000, "oversized registered link closed");
    await waitUntil(() => !registry.nodeAlive("node-big"), 2000, "node marked offline");
  }, 20000);

  it("connection caps: per source IP and total (RATE_LIMITED)", async () => {
    const hold = async (
      opts: { maxConnections?: number; maxConnectionsPerIp: number }, n: number,
    ): Promise<void> => {
      registry.stop();
      registry = new RegistryServer({
        port: 0, noiseStatic: x25519Generate(), preAuthTimeoutMs: 60_000, ...opts,
      });
      port = await registry.start(0);
      // all test peers share 127.0.0.1, so both caps are exercised the same way
      const held = Array.from({ length: n }, () => rawPeer(port));
      await Promise.all(held.map((h) => new Promise<void>((r) => h.sock.on("connect", () => r()))));
      await sleep(100);
      expect(held.every((h) => h.lines.length === 0)).toBe(true);

      const extra = Array.from({ length: 2 }, () => rawPeer(port));
      await waitUntil(
        () => extra.every((e) => e.lines.some((l) => l.code === "RATE_LIMITED")),
        3000, "connections beyond the cap rejected");
      for (const e of extra) await waitUntil(() => e.sock.destroyed, 3000, "rejected peer closed");

      // freeing one slot lets the next connection in
      held[0]!.sock.destroy();
      await sleep(200);
      const node = scriptNode(port, "node-cap", token, ["execute"], () => {});
      await waitOnline("node-cap");
      node.destroy();
      for (const h of held.slice(1)) h.sock.destroy();
    };

    await hold({ maxConnectionsPerIp: 4 }, 4);
    await hold({ maxConnections: 3, maxConnectionsPerIp: 32 }, 3);
  }, 20000);
});
