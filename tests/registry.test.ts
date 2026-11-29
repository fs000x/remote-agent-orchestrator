/**
 * Registry routing E2E (flat mode, v1.1):
 *  - role enforcement (execute default, initiate requires pairing)
 *  - route-goal/steer/cancel/status/attach through real sockets
 *  - ledger denials (NODE_OFFLINE / TARGET_NOT_EXECUTOR / ROLE_DENIED /
 *    CYCLE_DETECTED)
 *  - registry node overlay → honest execution matrix
 *  - orchestrator-level dispatch → collect through RegistryTransport
 */
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MultiTransport, RegistryServer, RegistryTransport,
} from "../src/registry/server.js";
import { RegistryClient } from "../src/registry/client.js";
import { DeviceRegistry } from "../src/devices.js";
import { Orchestrator } from "../src/orchestrator.js";
import { x25519Generate } from "../src/runtime/noise.mjs";
import { readFileSync } from "node:fs";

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

function oneShot(port: number, msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    setTimeout(() => resolve(null), 4000);
  });
}

interface ScriptedNode {
  nodeId: string;
  lines: any[];
  receivedGoals: any[];
  receivedInjects: any[];
  send: (obj: Record<string, unknown>) => void;
  destroy: () => void;
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
}

/** plain-register executor node; per-goal behavior driven by `onFrame` */
function scriptNode(
  port: number,
  nodeId: string,
  tok: string,
  roles: string[],
  onFrame: (frame: any, send: (obj: Record<string, unknown>) => void) => void,
): ScriptedNode {
  const sock = connect({ host: "127.0.0.1", port });
  const lines: any[] = [];
  const node: ScriptedNode = {
    nodeId,
    lines,
    receivedGoals: [],
    receivedInjects: [],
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
    if (m.cmd === "goal") node.receivedGoals.push(m);
    if (m.cmd === "inject") node.receivedInjects.push(m);
    onFrame(m, node.send);
  });
  sock.on("connect", () => {
    sock.write(JSON.stringify({
      cmd: "register", nodeId, token: tok, roles,
    }) + "\n");
  });
  return node;
}

/** standard executor behavior: complete goals successfully, ack injects */
function executorBehavior(node: ScriptedNode): void {
  // wired in onFrame below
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
  const pc = await oneShot(port, {
    cmd: "pair-create", adminToken: token, nodeId,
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
    await new Promise((r) => setTimeout(r, 50));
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
      cmd: "pair-create", adminToken: token, nodeId: "node-paired",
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
    await executor.waitFor((m) => m.type === "registered");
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
    await executor.waitFor((m) => m.type === "registered");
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
    await executor.waitFor((m) => m.type === "registered");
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
    await executor.waitFor((m) => m.type === "registered");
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

  it("CYCLE_DETECTED when the target is already in provenance", async () => {
    const initiator = await mkInitiator("node-init");
    const executor = mkExecutor(port, "node-exec", token);
    await executor.waitFor((m) => m.type === "registered");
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
    await executor.waitFor((m) => m.type === "registered");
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
    await executor.waitFor((m) => m.type === "registered");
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

