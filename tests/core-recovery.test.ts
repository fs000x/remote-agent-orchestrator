/**
 * v2 core lifecycle at the orchestrator layer (DESIGN-V2 §15):
 *
 *  §15.1 a goal record exists from dispatch on, follows state changes within
 *        a second, and is final the moment a terminal state is decided; a
 *        restarted core re-attaches what was running and never re-dispatches
 *  §15.4 a draining core refuses new work (CORE_DRAINING, retryable) and a
 *        DAG stops launching nodes
 *  §15.5 in-memory history is bounded, operationId receipts survive a
 *        restart, on-disk records are cleaned up
 *
 * All transports are fakes; no network, no real ~/.rao (AGENTS.md §8).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Orchestrator, type GoalChannel, type GoalRecord, type Transport,
} from "../src/orchestrator.js";
import { DeviceRegistry } from "../src/devices.js";
import { OperationLedger, fingerprint } from "../src/ledger.js";
import { ErrorCode, RaoError, type RaoEvent } from "../src/protocol.js";
import { statePaths } from "../src/core/paths.js";
import { cleanupState } from "../src/core/state.js";

/* ---------------- fakes ---------------- */

/** a goal's event buffer on the "executor"; it outlives any core process */
class ExecGoal {
  events: RaoEvent[] = [];
  seqs: number[] = [];
  live = new Set<FakeChannel>();

  constructor(readonly goalId: string) {}

  push(kind: RaoEvent["kind"], data: Record<string, unknown>): void {
    this.seqs.push(this.seqs.length + 1);
    this.events.push({ protocol: "rao/1", kind, goalId: this.goalId, ts: Date.now(), data });
    for (const ch of this.live) ch.wake();
  }
}

class FakeChannel implements GoalChannel {
  events: RaoEvent[] = [];
  event_seqs: Array<number | null> = [];
  stderr_text: string[] = [];
  exit_code: number | null = null;
  killed = false;
  closed = false;
  supports_resume = true;
  private waiters: Array<{
    since: number;
    resolve: (v: [RaoEvent | null, number]) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(
    readonly goalId: string,
    private readonly goal: ExecGoal,
  ) {
    goal.live.add(this);
  }

  /** the executor produced something: catch up, one event per waiter */
  wake = (): void => {
    while (this.events.length < this.goal.events.length) {
      this.events.push(this.goal.events[this.events.length]!);
      this.event_seqs.push(this.goal.seqs[this.event_seqs.length]!);
    }
    const w = this.waiters[0];
    if (w && this.events.length > w.since) {
      clearTimeout(w.timer);
      this.waiters.shift();
      w.resolve([this.events[w.since]!, w.since + 1]);
    }
  };

  waitEvent(since: number, timeoutMs: number): Promise<[RaoEvent | null, number]> {
    this.wake();
    if (this.events.length > since) {
      return Promise.resolve([this.events[since]!, since + 1]);
    }
    if (this.closed) return Promise.resolve([null, since]);
    return new Promise((resolve) => {
      const entry = {
        since,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== entry);
          resolve([null, since]);
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  writeLine(): boolean { return !this.closed; }
  alive(): boolean { return !this.closed && this.exit_code === null; }
  kill(): void { this.killed = true; this.exit_code = 137; }

  close(): void {
    this.closed = true;
    this.goal.live.delete(this);
    for (const w of this.waiters) clearTimeout(w.timer);
    this.waiters = [];
  }

  waitExit(timeoutMs: number): Promise<number | null> {
    if (this.exit_code !== null) return Promise.resolve(this.exit_code);
    return new Promise((resolve) => setTimeout(() => resolve(this.exit_code), timeoutMs));
  }
}

/** the executor side, shared by every core process of a test */
class Executor {
  goals = new Map<string, ExecGoal>();
  steers: Array<{ goalId: string; payload: Record<string, unknown> }> = [];
  opens = 0;
  attaches = 0;
  /** while set, every attach fails with this error (device offline) */
  offline: Error | null = null;

  transport(): Transport {
    const ex = this;
    return {
      async openSession(goalId) {
        ex.opens++;
        const g = new ExecGoal(goalId);
        g.push("started", {});
        ex.goals.set(goalId, g);
        return new FakeChannel(goalId, g);
      },
      async openResumeSession(goalId) {
        ex.attaches++;
        if (ex.offline) throw ex.offline;
        const g = ex.goals.get(goalId);
        // what the real daemon answers for a goal it no longer has
        if (!g) throw new RaoError(ErrorCode.GoalNotFound, "executor no longer has goal");
        return new FakeChannel(goalId, g);
      },
      async steer(_device, goalId, payload) {
        ex.steers.push({ goalId, payload });
        const g = ex.goals.get(goalId);
        if (!g) return false;
        if (payload.type === "cancel" && !g.events.some((e) => e.kind === "result")) {
          g.push("result", {
            status: "cancelled", summary: String(payload.reason ?? "cancelled"),
            steps: [], artifacts: [], assumptions: [], steerNotes: [], metrics: {},
          });
        }
        return true;
      },
    };
  }
}

const SUCCESS = (summary: string) => ({
  status: "success", summary,
  steps: [], artifacts: [], assumptions: [], steerNotes: [],
  metrics: { stepAttempts: 1, retries: 0, durationMs: 1 },
});

function mkGoal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "rao/1",
    objective: "do the thing",
    agent: "builtin",
    plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi" }] },
    constraints: { timeoutMs: 15_000 },
    ...over,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(10);
  expect(pred(), what).toBe(true);
}

/* ---------------- harness ---------------- */

let root: string;
let paths: ReturnType<typeof statePaths>;
let registry: DeviceRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rao-recover-"));
  process.env.RAO_STATE_DIR = root;
  delete process.env.RAO_MERGE_NODES;
  paths = statePaths();
  const cfg = join(root, "devices.json");
  writeFileSync(cfg, JSON.stringify({
    settings: {},
    devices: [{
      id: "d1", host: "127.0.0.1", user: "u",
      auth: { type: "password", password: "never-on-disk" },
    }],
  }));
  registry = new DeviceRegistry(cfg);
  await registry.reload();
});

afterEach(() => {
  delete process.env.RAO_STATE_DIR;
  delete process.env.RAO_MERGE_NODES;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface OrchOpts {
  recoveryBudgetMs?: number;
  runsMaxTerminal?: number;
  runsRetentionMs?: number;
}

/** a core process, bound to the shared state directory of the test */
function boot(executor: Executor, opts: OrchOpts = {}): Orchestrator {
  return new Orchestrator({
    registry,
    transport: executor.transport(),
    store: { goals: paths.goals, reports: paths.reports, dags: paths.dags },
    maxConcurrentGoals: 8,
    ...opts,
  });
}

function rec(goalId: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(paths.goals, `${goalId}.json`), "utf8"));
  } catch {
    return null;
  }
}

/** a record as the previous core left it */
async function leftBehind(goalId: string, state: "queued" | "running" | "ask_waiting" | "done",
  deviceId = "d1"): Promise<void> {
  const orch = boot(new Executor());
  await orch.runStore.saveRecord(goalId, {
    goal: { ...mkGoal(), goalId, deviceId } as GoalRecord["goal"],
    device: { id: deviceId },
    state,
    error: null,
    result: state === "done" ? SUCCESS("x") : null,
    events: [],
    stderrTail: [],
    dispatchedMs: Date.now() - 5000,
    finishedMs: state === "done" ? Date.now() : null,
    updatedAt: Date.now(),
    origin: null,
  });
}

describe("§15.1 dispatch-time persistence", () => {
  it("the record exists from dispatch on: 'running' before anything is sent, no device credential", async () => {
    const executor = new Executor();
    const orch = boot(executor);
    const [d] = orch.dispatch(["d1"], mkGoal(), { client: "zcode", session: "s-1" });
    await orch.getRun(d.goalId)!.persistChain;
    expect(rec(d.goalId)).toMatchObject({
      goal: { goalId: d.goalId, deviceId: "d1" },
      device: { id: "d1", host: "127.0.0.1", user: "u" },
      state: "running",
      finishedMs: null,
      origin: { client: "zcode", session: "s-1" },
    });
    expect(rec(d.goalId)!.events).toEqual([]); // the stream is written at terminal
    expect(JSON.stringify(rec(d.goalId))).not.toContain("never-on-disk");
    expect(executor.opens).toBe(1); // the record led, the session followed

    const run = orch.getRun(d.goalId)!;
    await waitFor(() => run.chan !== null, 2000, "session opened");
    // state changes and events are numbered per goal for local subscribers
    expect(run.log[0]).toMatchObject({ seq: 1, type: "state", state: "running" });
    expect(run.log[1]).toMatchObject({ seq: 2, type: "event", event: { kind: "started" } });
  });

  it("a terminal decision is on disk the moment it is made, with the event stream", async () => {
    const executor = new Executor();
    const orch = boot(executor);
    const [d] = orch.dispatch(["d1"], mkGoal());
    await waitFor(() => orch.getRun(d.goalId)!.chan !== null, 2000, "session opened");
    executor.goals.get(d.goalId)!.push("result", SUCCESS("all good"));
    await waitFor(() => rec(d.goalId)?.state === "done", 3000, "terminal record on disk");
    expect(rec(d.goalId)).toMatchObject({
      state: "done",
      result: { status: "success", summary: "all good" },
    });
    expect(rec(d.goalId)!.finishedMs).toBeTypeOf("number");
    await orch.getRun(d.goalId)!.waitTerminal(5000);
    expect((rec(d.goalId)!.events as RaoEvent[]).map((e) => e.kind)).toEqual(["started", "result"]);
  });

  it("any other state change is on disk within a second", async () => {
    const executor = new Executor();
    const orch = boot(executor);
    const [d] = orch.dispatch(["d1"], mkGoal());
    await waitFor(() => orch.getRun(d.goalId)!.chan !== null, 2000, "session opened");
    expect(rec(d.goalId)!.state).toBe("running");
    executor.goals.get(d.goalId)!.push("ask", { question: "which branch?" });
    await waitFor(() => rec(d.goalId)?.state === "ask_waiting", 2500, "ask_waiting within ~1 s");
    expect(orch.getRun(d.goalId)!.state).toBe("ask_waiting");
  });
});

describe("§15.1 restart recovery", () => {
  it("a running goal is re-attached after a restart and finishes with its result", async () => {
    const executor = new Executor();
    const core1 = boot(executor);
    const [d] = core1.dispatch(["d1"], mkGoal());
    await waitFor(() => core1.getRun(d.goalId)!.chan !== null, 2000, "session opened");
    await core1.getRun(d.goalId)!.persistChain;
    // the core dies: nothing is finalized, the record says "running"
    expect(rec(d.goalId)!.state).toBe("running");
    core1.getRun(d.goalId)!.chan!.close(); // a dead core no longer reads its channel

    const core2 = boot(executor);
    const t0 = Date.now();
    const out = await core2.recover();
    expect(out).toMatchObject({ resumed: [d.goalId], failed: [], unreadable: [] });
    const run = core2.getRun(d.goalId)!;
    expect(run.state).toBe("running");
    await waitFor(() => run.chan !== null, 2000, "re-attached");
    expect(Date.now() - t0).toBeLessThan(2000);
    // never re-dispatched: one open, ever; one attach
    expect(executor.opens).toBe(1);
    expect(executor.attaches).toBe(1);
    // the executor's buffer is replayed by seq
    await waitFor(() => run.chan!.events.length === 1, 2000, "replayed 'started'");
    expect(run.snapshot()).toMatchObject({ goalId: d.goalId, state: "running", dispatchedMs: run.dispatchedMs });

    executor.goals.get(d.goalId)!.push("progress", { phase: "running", stepId: "s1" });
    executor.goals.get(d.goalId)!.push("result", SUCCESS("finished after the restart"));
    await run.waitTerminal(5000);
    expect(run.state).toBe("done");
    expect(run.result?.summary).toBe("finished after the restart");
    expect(run.attemptCount).toBe(1); // recounted from the replay
    expect(rec(d.goalId)).toMatchObject({
      state: "done",
      result: { summary: "finished after the restart" },
    });
  });

  it("a goal that never left the core ('queued') is failed, not dispatched", async () => {
    const executor = new Executor();
    const orch = boot(executor);
    await leftBehind("q-1", "queued");
    const out = await orch.recover();
    expect(out).toMatchObject({ failed: ["q-1"], resumed: [] });
    const run = orch.getRun("q-1")!;
    await run.waitTerminal(5000);
    expect(run.state).toBe("failed");
    expect(String(run.error)).toMatch(/restarted before this goal was dispatched/);
    expect(rec("q-1")).toMatchObject({ state: "failed", result: { status: "failed" } });
    expect(executor.opens).toBe(0);
    expect(executor.attaches).toBe(0);
  });

  it("a goal whose device is gone is failed with a definite reason", async () => {
    const orch = boot(new Executor());
    await leftBehind("g-gone", "running", "removed-device");
    const out = await orch.recover();
    expect(out.failed).toEqual(["g-gone"]);
    const run = orch.getRun("g-gone")!;
    await run.waitTerminal(5000);
    expect(String(run.error)).toMatch(/device removed-device is no longer configured/);
  });

  it("gives up when the recovery budget runs out — a time budget, not an attempt count", async () => {
    const executor = new Executor();
    const orch = boot(executor, { recoveryBudgetMs: 1200 });
    await leftBehind("g-off", "running");
    executor.offline = new RaoError(ErrorCode.HostOffline, "ssh: connect ECONNREFUSED", true);
    const t0 = Date.now();
    expect(await orch.recover()).toMatchObject({ resumed: ["g-off"] });
    const run = orch.getRun("g-off")!;
    await run.waitTerminal(10_000);
    expect(run.state).toBe("failed");
    expect(String(run.error)).toMatch(/recovery budget exhausted after 1200ms/);
    const took = Date.now() - t0;
    // bounded by the budget: the last attempt starts before it runs out
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3000);
    // it really kept trying: more rounds than a single immediate retry
    expect(executor.attaches).toBeGreaterThanOrEqual(2);
    // the executor is told to stop, in case it is running the goal after all
    expect(executor.steers.filter((s) => s.payload.type === "cancel")).toHaveLength(1);
  });

  it("an executor that no longer has the goal ends the recovery at once", async () => {
    const orch = boot(new Executor(), { recoveryBudgetMs: 60_000 });
    await leftBehind("g-lost", "running");
    const t0 = Date.now();
    await orch.recover();
    const run = orch.getRun("g-lost")!;
    await run.waitTerminal(10_000);
    expect(run.state).toBe("failed");
    expect(String(run.error)).toMatch(/no longer has this goal/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("terminal records are left alone; unreadable ones are reported, not touched", async () => {
    const orch = boot(new Executor());
    await leftBehind("t-1", "done");
    writeFileSync(join(paths.goals, "broken.json"), "{ not json");
    const out = await orch.recover();
    expect(out).toMatchObject({ resumed: [], failed: [], unreadable: ["broken"] });
    expect(orch.getRun("t-1")).toBeUndefined();
    expect(existsSync(join(paths.goals, "broken.json"))).toBe(true);
  });
});

describe("§15.5 bounded history", () => {
  async function finish(orch: Orchestrator, executor: Executor, goalId: string): Promise<void> {
    await waitFor(() => orch.getRun(goalId)!.chan !== null, 3000, `session of ${goalId}`);
    executor.goals.get(goalId)!.push("result", SUCCESS(`done ${goalId}`));
    await orch.getRun(goalId)!.waitTerminal(5000);
  }

  it("finished runs are evicted past the cap; the disk record answers instead", async () => {
    const executor = new Executor();
    const orch = boot(executor, { runsMaxTerminal: 3, runsRetentionMs: 3_600_000 });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const [d] = orch.dispatch(["d1"], mkGoal());
      ids.push(d.goalId);
      await finish(orch, executor, d.goalId);
    }
    expect(orch.runs.size).toBe(3);
    expect(orch.getRun(ids[0]!)).toBeUndefined();
    expect(orch.getRun(ids[1]!)).toBeUndefined();
    expect(orch.getRun(ids[4]!)).toBeDefined();
    expect(await orch.lookup(ids[0]!)).toMatchObject({ goalId: ids[0], state: "done", persisted: true });
    expect((await orch.collect([ids[0]!])).matrix[0]).toMatchObject({ status: "success" });
    expect(rec(ids[0]!).state).toBe("done");
    // two hours later the rest goes too
    expect(orch.sweep(Date.now() + 2 * 3_600_000)).toBe(3);
    expect(orch.runs.size).toBe(0);
    expect(await orch.lookup("no-such-goal")).toBeNull();
  });

  it("a run that is not finished is never evicted", async () => {
    const executor = new Executor();
    const orch = boot(executor, { runsMaxTerminal: 1 });
    const [a] = orch.dispatch(["d1"], mkGoal());
    await finish(orch, executor, a.goalId);
    const [b] = orch.dispatch(["d1"], mkGoal());
    await waitFor(() => orch.getRun(b.goalId)!.chan !== null, 2000, "session opened");
    orch.sweep(Date.now() + 48 * 3_600_000);
    expect(orch.getRun(b.goalId)).toBeDefined();
    expect(orch.getRun(a.goalId)).toBeUndefined();
  });
});

describe("§15.4 draining", () => {
  it("dispatch and DAG dispatch are refused with a retryable CORE_DRAINING", () => {
    const orch = boot(new Executor());
    orch.draining = true;
    const caught = (fn: () => unknown): RaoError => {
      try { fn(); } catch (err) { return err as RaoError; }
      throw new Error("expected CORE_DRAINING");
    };
    const e1 = caught(() => orch.dispatch(["d1"], mkGoal()));
    expect(e1).toMatchObject({ code: ErrorCode.CoreDraining, retryable: true });
    const e2 = caught(() => orch.dispatchDag([{ key: "a", deviceId: "d1", goal: mkGoal() }], []));
    expect(e2).toMatchObject({ code: ErrorCode.CoreDraining, retryable: true });
    expect(orch.runs.size).toBe(0);
    orch.draining = false;
    expect(orch.dispatch(["d1"], mkGoal())).toHaveLength(1);
  });

  it("a DAG stops launching nodes: pending ones are skipped and it is marked interrupted", async () => {
    const executor = new Executor();
    const orch = boot(executor);
    const dag = orch.dispatchDag([
      { key: "a", deviceId: "d1", goal: mkGoal() },
      { key: "b", deviceId: "d1", goal: mkGoal() },
    ], [["a", "b"]]);
    await waitFor(() => executor.goals.size === 1, 3000, "node a dispatched");
    // the snapshot is on disk while the DAG runs
    const file = join(paths.dags, `dag-${dag.dagId}.json`);
    await waitFor(() => existsSync(file), 2000, "snapshot on disk");
    expect(JSON.parse(readFileSync(file, "utf8")).interrupted).toBe(false);

    orch.draining = true;
    const goalA = [...executor.goals.keys()][0]!;
    executor.goals.get(goalA)!.push("result", SUCCESS("a done"));
    await dag.thread;
    expect(dag.snapshot()).toMatchObject({
      interrupted: true,
      nodes: [
        { key: "a", state: "done", goalId: goalA },
        { key: "b", state: "skipped", goalId: null, reason: "core draining before dispatch" },
      ],
    });
    expect(executor.opens).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ interrupted: true });
  });

  it("after a restart an unfinished DAG is marked interrupted: dispatched nodes stay, the rest are skipped", async () => {
    const orch = boot(new Executor());
    await orch.runStore.saveDagSnapshot({
      dagId: "dag-old", policy: "success", edges: [["a", "b"]],
      nodes: [
        { key: "a", state: "running", goalId: "g-a" },
        { key: "b", state: "pending", goalId: null },
      ],
    });
    await orch.runStore.saveDagSnapshot({
      dagId: "dag-done", policy: "success", edges: [], finishedMs: 5,
      nodes: [{ key: "a", state: "done", goalId: "g-x" }],
    });
    const out = await orch.recover();
    expect(out.dagsInterrupted).toBe(1);
    expect(await orch.dagSnapshot("dag-old")).toMatchObject({
      interrupted: true,
      nodes: [
        { key: "a", state: "running", goalId: "g-a" },
        { key: "b", state: "skipped", reason: "core restarted before this node was dispatched" },
      ],
    });
    expect((await orch.dagSnapshot("dag-done"))!.interrupted).toBeUndefined();
    expect(await orch.dagSnapshot("dag-never")).toBeNull();
    // a live DAG answers from memory
    const dag = orch.dispatchDag([{ key: "x", deviceId: "d1", goal: mkGoal() }], []);
    expect(await orch.dagSnapshot(dag.dagId)).toMatchObject({ dagId: dag.dagId });
  });
});

describe("§15.5 operationId receipts survive a restart", () => {
  it("same key + same params -> the receipt of the previous core; a mismatch is still rejected", async () => {
    const path = join(root, "ledger.json");
    const errors: unknown[] = [];
    const a = new OperationLedger({ path, onPersistError: (e) => errors.push(e) });
    await a.load();
    const fn = vi.fn(async () => ({ status: "accepted" as const, goalId: "g-1" }));
    const r1 = await a.run("op-1", { deviceIds: ["d1"] }, fn);
    await a.flush();

    const b = new OperationLedger({ path, onPersistError: (e) => errors.push(e) });
    expect(await b.load()).toEqual({ loaded: 1, expired: 0 });
    const fn2 = vi.fn(async () => ({ status: "accepted" as const, goalId: "g-2" }));
    expect(await b.run("op-1", { deviceIds: ["d1"] }, fn2)).toEqual(r1);
    expect(fn2).not.toHaveBeenCalled();
    expect(() => b.check("op-1", { deviceIds: ["d2"] })).toThrow(/fingerprint mismatch/);
    await expect(
      b.run("op-1", { deviceIds: ["d2"] }, async () => ({ status: "accepted" as const })),
    ).rejects.toThrow(/fingerprint mismatch/);
    expect(errors).toEqual([]);
  });

  it("receipts are capped at maxEntries and expire after the TTL", async () => {
    const path = join(root, "ledger.json");
    const ledger = new OperationLedger({ path, ttlMs: 1000, maxEntries: 2 });
    for (const op of ["op-1", "op-2", "op-3"]) {
      await ledger.run(op, {}, async () => ({ status: "accepted" as const }));
    }
    expect(ledger.check("op-1", {})).toBeUndefined(); // pushed out by the cap
    expect(ledger.check("op-3", {})?.status).toBe("accepted");

    const fn = vi.fn(async () => ({ status: "accepted" as const }));
    expect(ledger.sweep(Date.now() + 2000)).toBe(2); // past the TTL: unknown again
    await ledger.run("op-3", {}, fn);
    expect(fn).toHaveBeenCalledTimes(1);

    // what expired while the core was down is dropped on load
    await ledger.flush();
    expect(await new OperationLedger({ path, ttlMs: 1000 }).load(Date.now() + 5000))
      .toEqual({ loaded: 0, expired: 1 });
  });

  it("a failed operation records nothing, so the same key may be retried", async () => {
    const ledger = new OperationLedger({ path: join(root, "ledger.json") });
    await expect(
      ledger.run("op-1", {}, async () => { throw new Error("device offline"); }),
    ).rejects.toThrow("device offline");
    const fn = vi.fn(async () => ({ status: "accepted" as const }));
    await ledger.run("op-1", {}, fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a missing or corrupt ledger file is an empty ledger, never a refused start", async () => {
    const errors: unknown[] = [];
    const path = join(root, "sub", "ledger.json");
    const fresh = new OperationLedger({ path, onPersistError: (e) => errors.push(e) });
    expect(await fresh.load()).toEqual({ loaded: 0, expired: 0 });
    await fresh.run("op-1", {}, async () => ({ status: "accepted" as const }));
    await fresh.flush();
    expect(JSON.parse(readFileSync(path, "utf8")).entries).toHaveLength(1);
    expect(errors).toEqual([]);

    for (const junk of ["{{{", JSON.stringify({ nope: true }), JSON.stringify({ entries: "x" })]) {
      writeFileSync(path, junk);
      const again = new OperationLedger({ path, onPersistError: (e) => errors.push(e) });
      expect(await again.load()).toEqual({ loaded: 0, expired: 0 });
      expect(again.check("op-1", {})).toBeUndefined();
    }
    expect(errors).toHaveLength(3);
  });

  it("a bad row does not cost the others", async () => {
    const path = join(root, "ledger.json");
    writeFileSync(path, JSON.stringify({
      v: 1,
      entries: [
        { operationId: "ok", fingerprint: fingerprint({ a: 1 }), status: "accepted", result: { goalId: "g" }, at: Date.now() },
        { operationId: 5 },
        null,
        { operationId: "no-hash", status: "accepted", at: Date.now() },
      ],
    }));
    const ledger = new OperationLedger({ path });
    expect(await ledger.load()).toEqual({ loaded: 1, expired: 0 });
    expect(ledger.check("ok", { a: 1 })).toMatchObject({ status: "accepted", result: { goalId: "g" } });
  });

  it("an operation still in flight is not persisted; the file holds no parameter bodies", async () => {
    const path = join(root, "ledger.json");
    const ledger = new OperationLedger({ path });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const op = ledger.run("op-1", { objective: "secret-objective-text" }, async () => {
      await gate;
      return { status: "accepted" as const, goalId: "g-1" };
    });
    await ledger.flush();
    expect(JSON.parse(readFileSync(path, "utf8")).entries).toHaveLength(0);
    release();
    await op;
    await ledger.flush();
    const text = readFileSync(path, "utf8");
    expect(JSON.parse(text).entries).toHaveLength(1);
    expect(text).not.toContain("secret-objective-text");
  });
});

describe("§15.5 on-disk cleanup", () => {
  const AGE = 30 * 86_400_000;

  async function put(dir: string, name: string, body: unknown, ageMs = 0): Promise<string> {
    await mkdir(dir, { recursive: true });
    const file = join(dir, name);
    await writeFile(file, typeof body === "string" ? body : JSON.stringify(body));
    if (ageMs) {
      const t = new Date(Date.now() - ageMs);
      utimesSync(file, t, t);
    }
    return file;
  }

  it("removes old terminal records; keeps fresh and non-terminal ones", async () => {
    await put(paths.goals, "old-done.json", { state: "done" }, AGE + 1000);
    await put(paths.goals, "old-failed.json", { state: "failed" }, AGE + 1000);
    await put(paths.goals, "old-running.json", { state: "running" }, AGE + 1000);
    await put(paths.goals, "new-done.json", { state: "done" });
    await put(paths.goals, "old-garbage.json", "{ not json", AGE + 1000);
    await put(paths.goals, "fresh-garbage.json", "{ not json");
    const out = await cleanupState(paths);
    expect([...out.goalsRemoved].sort()).toEqual(["old-done.json", "old-failed.json", "old-garbage.json"]);
    expect((await readdir(paths.goals)).sort()).toEqual(["fresh-garbage.json", "new-done.json", "old-running.json"]);
  });

  it("keeps at most maxFiles of each kind, dropping the oldest finished ones", async () => {
    for (let i = 0; i < 5; i++) {
      await put(paths.goals, `g${i}.json`, { state: "done" }, 10_000 - i);
      await put(paths.dags, `dag-d${i}.json`, { finishedMs: 1 }, 10_000 - i);
    }
    await put(paths.goals, "live.json", { state: "running" }, 50_000); // the oldest file
    const out = await cleanupState(paths, Date.now(), { maxFiles: 3 });
    expect(out.goalsRemoved).toEqual(["g0.json", "g1.json"]);
    expect(out.dagsRemoved).toEqual(["dag-d0.json", "dag-d1.json"]);
    expect((await readdir(paths.goals)).sort()).toEqual(["g2.json", "g3.json", "g4.json", "live.json"]);
    // an unfinished DAG is kept even when it is over the cap
    await put(paths.dags, "dag-live.json", { nodes: [] }, 60_000);
    expect((await cleanupState(paths, Date.now(), { maxFiles: 1 })).dagsRemoved).toEqual(["dag-d2.json", "dag-d3.json"]);
    expect(existsSync(join(paths.dags, "dag-live.json"))).toBe(true);
  });

  it("removes tmp files left by a write that died with the process", async () => {
    await put(paths.goals, "g.json.123.ab.tmp", "x", 3_600_001);
    await put(paths.goals, "g.json.123.cd.tmp", "x");
    await put(paths.reports, "report-1.json", {}, AGE * 2); // not this sweep's business
    const out = await cleanupState(paths);
    expect(out.goalsRemoved).toEqual(["g.json.123.ab.tmp"]);
    expect(existsSync(join(paths.goals, "g.json.123.cd.tmp"))).toBe(true);
    expect(existsSync(join(paths.reports, "report-1.json"))).toBe(true);
  });

  it("a missing state directory is not an error", async () => {
    expect(await cleanupState(paths)).toEqual({ goalsRemoved: [], dagsRemoved: [] });
  });
});

describe("RunStore hardening", () => {
  it("a goalId is a file name: path traversal reads and writes nothing", async () => {
    const orch = boot(new Executor());
    const devices = readFileSync(join(root, "devices.json"), "utf8");
    expect(await orch.runStore.load("../../devices")).toBeNull();
    expect(await orch.lookup("../../devices")).toBeNull();
    expect(await orch.runStore.load("..")).toBeNull();
    expect(await orch.runStore.loadDagSnapshot("../../devices")).toBeNull();
    await expect(orch.runStore.saveRecord("../evil", {} as GoalRecord)).rejects.toThrow(/unsafe goalId/);
    expect(readFileSync(join(root, "devices.json"), "utf8")).toBe(devices);
    expect(existsSync(join(root, "evil.json"))).toBe(false);
  });
});
