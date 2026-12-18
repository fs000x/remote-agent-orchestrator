/**
 * The executor inside the core (DESIGN-V2 §11, §15.2): frames in and out,
 * policy rejection, dedupe, attach/inject/status, EXECUTOR_RESTARTED.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../src/protocol.js";
import { Executor } from "../src/core/executor.js";
import { ExecutorPolicy } from "../src/core/policy.js";

let root: string;
let ws: string;
let execDir: string;
let frames: Array<Record<string, unknown>>;
let executor: Executor;
let closed = false;

function mk(opts: Partial<ConstructorParameters<typeof ExecutorPolicy>[0]> = {}): Executor {
  const policy = new ExecutorPolicy({
    workspace: { allow: [ws], default: ws },
    initiators: "*",
    agents: ["builtin"],
    claudeAutoApprove: false,
    ensureWorkspace: false,
    ...opts,
  }, "exec-1");
  return new Executor({
    policy, execDir,
    send: (f) => { if (!closed) frames.push(f); return true; },
    env: { ...process.env, RAO_EXEC_TEST: "from-executor-env" },
  });
}

function goal(goalId: string, command: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cmd: "goal",
    goal: {
      protocol: "rao/1", goalId, deviceId: "exec-1",
      objective: `run ${command}`, agent: "builtin",
      workspace: ws,
      initiatorId: "init-1",
      plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command, success: { exitCode: 0 } }] },
      constraints: { timeoutMs: 15000 },
      ...over,
    },
  };
}

const of = (type: string, goalId?: string): Array<Record<string, unknown>> =>
  frames.filter((f) => f.type === type && (goalId === undefined || f.goalId === goalId));

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  expect(pred(), what).toBe(true);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-exec-"));
  ws = join(root, "ws");
  execDir = join(root, "exec");
  // the workspace has to exist: policy step 4 refuses a missing one
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(execDir, { recursive: true });
  frames = [];
  closed = false;
  executor = mk();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("executor: accepted goals", () => {
  it("runs a goal in-process, streams events with seq, ends with goal_status, persists state/exec", async () => {
    executor.handleFrame(goal("g-ok", "echo hello-executor"));
    expect(of("goal_accepted", "g-ok")).toHaveLength(1);
    await waitFor(() => of("goal_status", "g-ok").length === 1, 8000, "goal_status");
    const status = of("goal_status", "g-ok")[0]!;
    expect(status).toMatchObject({ status: "success", exit: 0 });
    const events = of("event", "g-ok");
    const kinds = events.map((e) => (e.event as { kind: string }).kind);
    expect(kinds[0]).toBe("started");
    expect(kinds).toContain("step_result");
    expect(kinds.at(-1)).toBe("result");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    const stepResult = events.find((e) => (e.event as { kind: string }).kind === "step_result")!;
    expect(JSON.stringify(stepResult.event)).toContain("hello-executor");

    const rec = JSON.parse(readFileSync(join(execDir, "g-ok.json"), "utf8"));
    expect(rec).toMatchObject({
      goalId: "g-ok", initiatorId: "init-1", status: "success", exitCode: 0,
    });
    expect(rec.events.length).toBe(events.length);
    expect(rec.finishedMs).toBeGreaterThan(0);
  });

  it("children inherit the executor environment snapshot", async () => {
    executor.handleFrame(goal("g-env", `node -e "console.log(process.env.RAO_EXEC_TEST)"`));
    await waitFor(() => of("goal_status", "g-env").length === 1, 8000, "goal_status");
    expect(of("goal_status", "g-env")[0]).toMatchObject({ status: "success" });
    expect(JSON.stringify(frames.filter((f) => f.goalId === "g-env"))).toContain("from-executor-env");
  });
});

describe("executor: policy rejection", () => {
  it("rejects before anything runs and reports the stable code", async () => {
    const strict = mk({ initiators: ["trusted-only"] });
    executor = strict;
    strict.handleFrame(goal("g-deny", "echo must-not-run"));
    expect(of("goal_rejected", "g-deny")[0]).toMatchObject({ code: ErrorCode.InitiatorDenied });
    expect(of("goal_accepted", "g-deny")).toHaveLength(0);
    await sleep(100);
    expect(of("event", "g-deny")).toHaveLength(0);
    expect(existsSync(join(execDir, "g-deny.json"))).toBe(false);
  });

  it("workspace outside the allow-list is WORKSPACE_DENIED (prefix and symlink too)", () => {
    const outside = join(root, "outside");
    require("node:fs").mkdirSync(outside);
    executor.handleFrame(goal("g-out", "echo x", { workspace: outside }));
    expect(of("goal_rejected", "g-out")[0]).toMatchObject({ code: ErrorCode.WorkspaceDenied });
    // the string-prefix sibling: ws + "-evil"
    const sibling = `${ws}-evil`;
    require("node:fs").mkdirSync(sibling);
    executor.handleFrame(goal("g-prefix", "echo x", { workspace: sibling }));
    expect(of("goal_rejected", "g-prefix")[0]).toMatchObject({ code: ErrorCode.WorkspaceDenied });
    executor.handleFrame(goal("g-missing", "echo x", { workspace: join(ws, "nope") }));
    expect(of("goal_rejected", "g-missing")[0]).toMatchObject({ code: ErrorCode.WorkspaceNotFound });
  });
});

describe("executor: dedupe, attach, status", () => {
  it("a second goal frame for a known goalId never runs the engine twice", async () => {
    executor.handleFrame(goal("g-dup", "sleep 0.4 && echo once"));
    await waitFor(() => of("event", "g-dup").length >= 1, 3000, "started");
    executor.handleFrame(goal("g-dup", "sleep 0.4 && echo once"));
    expect(of("goal_accepted", "g-dup")).toHaveLength(2);
    expect(of("goal_rejected", "g-dup")).toHaveLength(0);
    await waitFor(() => of("goal_status", "g-dup").length === 1, 8000, "finished");
    // resending after it finished: accepted + terminal replay, still no re-run
    const before = of("event", "g-dup").length;
    executor.handleFrame(goal("g-dup", "sleep 0.4 && echo once"));
    expect(of("goal_accepted", "g-dup")).toHaveLength(3);
    expect(of("event", "g-dup").length).toBe(before * 2);
    expect(of("goal_status", "g-dup")).toHaveLength(2);
    const results = of("event", "g-dup").filter((e) => (e.event as { kind: string }).kind === "result");
    expect(results).toHaveLength(2); // the original result and its replay only
  });

  it("attach replays buffered events and the terminal state; unknown goalId -> error", async () => {
    executor.handleFrame(goal("g-att", "echo attached"));
    await waitFor(() => of("goal_status", "g-att").length === 1, 8000, "finished");
    const originalEvents = of("event", "g-att").length;
    executor.handleFrame({ cmd: "attach", goalId: "g-att", initiatorId: "init-1" });
    expect(of("attached", "g-att")[0]).toMatchObject({
      initiatorId: "init-1", status: "success",
    });
    expect(of("event", "g-att").length).toBe(originalEvents * 2);
    expect(of("goal_status", "g-att").length).toBe(2);
    executor.handleFrame({ cmd: "attach", goalId: "ghost", initiatorId: "init-1" });
    expect(frames.find((f) => f.type === "error" && f.goalId === "ghost")).toMatchObject({
      message: "unknown goalId",
    });
    executor.handleFrame({ cmd: "status", goalId: "g-att", initiatorId: "init-1" });
    const snap = frames.find((f) => f.type === "goal_snapshot")!;
    expect(snap).toMatchObject({ goalId: "g-att", status: "success", exit: 0 });
    expect((snap.events as unknown[]).length).toBeGreaterThan(0);
  });

  it("status/attach/inject/duplicate goal from another initiator are refused without replay", async () => {
    executor.handleFrame(goal("g-own", "echo own"));
    await waitFor(() => of("goal_status", "g-own").length === 1, 8000, "finished");
    frames = [];
    executor.handleFrame({ cmd: "attach", goalId: "g-own", initiatorId: "intruder" });
    expect(of("attached", "g-own")).toHaveLength(0);
    expect(of("event", "g-own")).toHaveLength(0);
    expect(frames.find((f) => f.type === "error" && f.goalId === "g-own")).toMatchObject({
      code: ErrorCode.GoalConflict, message: "initiator mismatch on attach",
    });

    frames = [];
    executor.handleFrame({ cmd: "status", goalId: "g-own", initiatorId: "intruder" });
    expect(frames.find((f) => f.type === "goal_snapshot")).toBeUndefined();
    expect(frames.find((f) => f.type === "error" && f.goalId === "g-own")).toMatchObject({
      code: ErrorCode.RoleDenied, message: "not your goal",
    });

    frames = [];
    executor.handleFrame({
      cmd: "inject", goalId: "g-own", ack: "x", initiatorId: "intruder",
      payload: { type: "steer", message: "x" },
    });
    expect(of("receipt", "g-own")[0]).toMatchObject({ queued: "dropped", reason: "not your goal" });

    frames = [];
    executor.handleFrame(goal("g-own", "echo own", { initiatorId: "intruder" }));
    expect(of("goal_accepted", "g-own")).toHaveLength(0);
    expect(of("event", "g-own")).toHaveLength(0);
    expect(of("goal_rejected", "g-own")[0]).toMatchObject({ code: ErrorCode.GoalConflict });

    // the real initiator still gets the replay
    frames = [];
    executor.handleFrame({ cmd: "attach", goalId: "g-own", initiatorId: "init-1" });
    expect(of("attached", "g-own")[0]).toMatchObject({ status: "success", initiatorId: "init-1" });
    expect(of("event", "g-own").length).toBeGreaterThan(0);
  });
});

describe("executor: inject (steer / cancel)", () => {
  it("a cancel injection is delivered, stops the step's process tree, and the goal ends cancelled", async () => {
    executor.handleFrame(goal("g-cancel", "sleep 30"));
    await waitFor(() => of("event", "g-cancel").some((e) => JSON.stringify(e).includes("running")), 4000, "step running");
    const t0 = Date.now();
    executor.handleFrame({
      cmd: "inject", goalId: "g-cancel", ack: "ack-1", initiatorId: "init-1",
      payload: { type: "cancel", reason: "test cancel" },
    });
    const receipt = of("receipt", "g-cancel")[0]!;
    expect(receipt).toMatchObject({ ack: "ack-1", queued: "delivered" });
    await waitFor(() => of("goal_status", "g-cancel").length === 1, 5000, "cancelled");
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(of("goal_status", "g-cancel")[0]).toMatchObject({ status: "cancelled" });
    expect(JSON.parse(readFileSync(join(execDir, "g-cancel.json"), "utf8"))).toMatchObject({ status: "cancelled" });
  });

  it("an injection for a finished or unknown goal is dropped with a reason", async () => {
    executor.handleFrame(goal("g-done", "echo quick"));
    await waitFor(() => of("goal_status", "g-done").length === 1, 8000, "finished");
    executor.handleFrame({ cmd: "inject", goalId: "g-done", ack: "a", initiatorId: "init-1", payload: { type: "steer", message: "x" } });
    expect(of("receipt", "g-done")[0]).toMatchObject({ queued: "dropped", reason: "goal already finished" });
    executor.handleFrame({ cmd: "inject", goalId: "ghost", ack: "b", initiatorId: "init-1", payload: { type: "cancel" } });
    expect(frames.find((f) => f.type === "receipt" && f.goalId === "ghost")).toMatchObject({
      queued: "dropped", reason: "unknown goalId",
    });
  });
});

describe("executor: restart recovery (§15.2)", () => {
  it("a record left running becomes a failed result with EXECUTOR_RESTARTED; attach picks it up", async () => {
    const fs = require("node:fs") as typeof import("node:fs");
    fs.writeFileSync(join(execDir, "g-old.json"), JSON.stringify({
      goalId: "g-old", initiatorId: "init-1",
      goal: { protocol: "rao/1", goalId: "g-old", objective: "x", deviceId: "exec-1" },
      status: "running", exitCode: null,
      events: [{ protocol: "rao/1", kind: "started", goalId: "g-old", ts: 1, data: {} }],
      dropped: 0, startedMs: 100, finishedMs: null,
    }));
    fs.writeFileSync(join(execDir, "broken.json"), "{ not json");
    const fresh = mk();
    const out = await fresh.recover();
    expect(out.failed).toEqual(["g-old"]);
    expect(out.unreadable).toEqual(["broken"]);
    const rec = JSON.parse(readFileSync(join(execDir, "g-old.json"), "utf8"));
    expect(rec.status).toBe("failed");
    expect(rec.exitCode).toBe(1);
    const last = rec.events.at(-1);
    expect(last.kind).toBe("result");
    expect(last.data).toMatchObject({
      status: "failed", code: ErrorCode.ExecutorRestarted,
    });
    expect(last.data.summary).toContain("EXECUTOR_RESTARTED");

    frames = [];
    fresh.handleFrame({ cmd: "attach", goalId: "g-old", initiatorId: "init-1" });
    expect(of("attached", "g-old")[0]).toMatchObject({ status: "failed", initiatorId: "init-1" });
    const evs = of("event", "g-old");
    expect(evs.map((e) => (e.event as { kind: string }).kind)).toEqual(["started", "result"]);
    expect(of("goal_status", "g-old")[0]).toMatchObject({ status: "failed", exit: 1 });
  });

  it("a terminal record is untouched by recover()", async () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const done = JSON.stringify({
      goalId: "g-fin", initiatorId: "i", goal: { goalId: "g-fin" },
      status: "success", exitCode: 0, events: [], dropped: 0, startedMs: 1, finishedMs: 2,
    });
    fs.writeFileSync(join(execDir, "g-fin.json"), done);
    const fresh = mk();
    expect(await fresh.recover()).toEqual({ failed: [], unreadable: [] });
    expect(readFileSync(join(execDir, "g-fin.json"), "utf8")).toBe(done);
  });
});

describe("executor: drain", () => {
  it("cancelAll cancels running goals and waits for them to settle", async () => {
    executor.handleFrame(goal("g-drain", "sleep 30"));
    await waitFor(() => of("event", "g-drain").length >= 1, 3000, "started");
    const t0 = Date.now();
    await executor.cancelAll("core stopping");
    expect(Date.now() - t0).toBeLessThan(6000);
    await waitFor(() => of("goal_status", "g-drain").length === 1, 4000, "final status");
    expect(of("goal_status", "g-drain")[0]).toMatchObject({ status: "cancelled" });
    await executor.flush();
    expect(JSON.parse(readFileSync(join(execDir, "g-drain.json"), "utf8")).status).toBe("cancelled");
  });
});

describe("executor: retention, lazy disk load, live reconfigure", () => {
  it("evicts terminal goals after the limit and TTL; attach/status/dedupe fall back to disk", async () => {
    let now = 1_000_000;
    const policy = new ExecutorPolicy({
      workspace: { allow: [ws], default: ws },
      initiators: "*", agents: ["builtin"], claudeAutoApprove: false, ensureWorkspace: false,
    }, "exec-1");
    const ex = new Executor({
      policy, execDir,
      send: (f) => { if (!closed) frames.push(f); return true; },
      terminalMax: 1,
      terminalTtlMs: 10_000,
      now: () => now,
    });
    ex.handleFrame(goal("g-1", "echo one"));
    await waitFor(() => of("goal_status", "g-1").length === 1, 8000, "g-1 done");
    ex.handleFrame(goal("g-2", "echo two"));
    await waitFor(() => of("goal_status", "g-2").length === 1, 8000, "g-2 done");
    // terminalMax=1: the older terminal goal left memory, the disk file stays
    expect((ex as unknown as { goals: Map<string, unknown> }).goals.has("g-1")).toBe(false);
    expect((ex as unknown as { goals: Map<string, unknown> }).goals.has("g-2")).toBe(true);
    expect(existsSync(join(execDir, "g-1.json"))).toBe(true);

    // attach lazy-loads the evicted record from disk
    frames = [];
    ex.handleFrame({ cmd: "attach", goalId: "g-1", initiatorId: "init-1" });
    expect(of("attached", "g-1")[0]).toMatchObject({ status: "success", initiatorId: "init-1" });
    expect(of("event", "g-1").length).toBeGreaterThan(0);
    expect(of("goal_status", "g-1")[0]).toMatchObject({ status: "success", exit: 0 });

    // a duplicate goal frame after eviction never re-runs the engine
    frames = [];
    ex.handleFrame(goal("g-1", "echo one"));
    expect(of("goal_accepted", "g-1")).toHaveLength(1);
    expect(of("goal_rejected", "g-1")).toHaveLength(0);
    await sleep(120);
    const started = of("event", "g-1").filter((e) => (e.event as { kind: string }).kind === "started");
    expect(started).toHaveLength(1); // replay only
    expect(of("goal_status", "g-1")).toHaveLength(1);

    // TTL expiry drops the last terminal goal; status still reads the disk
    now += 10_001;
    expect(ex.sweep()).toBe(1);
    expect((ex as unknown as { goals: Map<string, unknown> }).goals.size).toBe(0);
    frames = [];
    ex.handleFrame({ cmd: "status", goalId: "g-2", initiatorId: "init-1" });
    expect(frames.find((f) => f.type === "goal_snapshot" && f.goalId === "g-2")).toMatchObject({
      status: "success", exit: 0,
    });
  });

  it("recover leaves terminal records on disk instead of loading them into memory", async () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const done = JSON.stringify({
      goalId: "g-fin", initiatorId: "i", goal: { goalId: "g-fin" },
      status: "success", exitCode: 0, events: [], dropped: 0, startedMs: 1, finishedMs: 2,
    });
    fs.writeFileSync(join(execDir, "g-fin.json"), done);
    const fresh = mk();
    expect(await fresh.recover()).toEqual({ failed: [], unreadable: [] });
    expect((fresh as unknown as { goals: Map<string, unknown> }).goals.size).toBe(0);
    frames = [];
    fresh.handleFrame({ cmd: "attach", goalId: "g-fin", initiatorId: "i" });
    expect(of("attached", "g-fin")[0]).toMatchObject({ status: "success", initiatorId: "i" });
  });

  it("reconfigure swaps the policy in a running executor without a restart", async () => {
    const strict = new ExecutorPolicy({
      workspace: { allow: [ws], default: ws },
      initiators: ["only-a"], agents: ["builtin"], claudeAutoApprove: false, ensureWorkspace: false,
    }, "exec-1");
    const ex = new Executor({
      policy: strict, execDir,
      send: (f) => { if (!closed) frames.push(f); return true; },
      terminalMax: 10,
      terminalTtlMs: 60_000,
    });
    ex.handleFrame(goal("g-live", "echo live"));
    expect(of("goal_rejected", "g-live")[0]).toMatchObject({ code: ErrorCode.InitiatorDenied });
    const open = new ExecutorPolicy({
      workspace: { allow: [ws], default: ws },
      initiators: "*", agents: ["builtin"], claudeAutoApprove: false, ensureWorkspace: false,
    }, "exec-1");
    ex.reconfigure(open);
    ex.handleFrame(goal("g-live", "echo live"));
    await waitFor(() => of("goal_status", "g-live").length === 1, 8000, "reconfigured goal runs");
    expect(of("goal_status", "g-live")[0]).toMatchObject({ status: "success", exit: 0 });
  });
});
