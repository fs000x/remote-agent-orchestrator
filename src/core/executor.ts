/**
 * The executor inside the core (DESIGN-V2 §11, §15.2): this machine's
 * `execute` role. Goals arrive over the node link as `goal` frames, pass
 * the six-step policy, then run in-process on GoalEngine (rda.mjs, imported
 * directly — no deployed runtime any more).
 *
 * Wire (executor side of rao-link/2):
 *   ← goal {goal}                          → goal_accepted | goal_rejected
 *   ← inject {goalId, payload, ack}        → receipt {goalId, ack, queued}
 *   ← status {goalId}                      → goal_snapshot
 *   ← attach {goalId}                      → attached {goalId, initiatorId, status}
 *                                            + replayed events (seq) + goal_status
 *   → event / goal_status                  (routed by the server's ledger)
 *
 * State (state/exec/<goalId>.json) is written when a goal is accepted.
 * A record left `running` by a core that died is turned into a `failed`
 * result carrying EXECUTOR_RESTARTED at the next start, so the initiator's
 * attach gets a definite answer instead of waiting out the silence watchdog.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { ErrorCode, LIMITS, PROTOCOL_VERSION, type RaoEvent } from "../protocol.js";
import { writeFileAtomic } from "./jsonfile.js";
import type { ExecutorPolicy } from "./policy.js";
import { GoalEngine } from "../runtime/rda.mjs";

export type ExecStatus = "running" | "success" | "partial" | "failed" | "timeout" | "cancelled";

export interface ExecRecord {
  goalId: string;
  initiatorId: string | null;
  goal: Record<string, unknown>;
  status: ExecStatus;
  exitCode: number | null;
  events: RaoEvent[];
  /** events dropped from the head of the buffer (seq no longer starts at 1) */
  dropped: number;
  startedMs: number;
  finishedMs: number | null;
}

interface LiveGoal {
  rec: ExecRecord;
  engine: { inject(obj: Record<string, unknown>): void; run(): Promise<number> } | null;
  done: Promise<void>;
  finish: () => void;
}

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

export interface ExecutorOptions {
  policy: ExecutorPolicy;
  /** state/exec */
  execDir: string;
  /** send one frame over the node link; false when the link is down */
  send: (frame: Record<string, unknown>) => boolean;
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
  /** environment for step child processes (tool env snapshot + executor.env) */
  env?: NodeJS.ProcessEnv | null;
}

export class Executor {
  private readonly goals = new Map<string, LiveGoal>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly log: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;

  constructor(private readonly opts: ExecutorOptions) {
    this.log = opts.log ?? (() => {});
  }

  /* ---------------- startup: records left running (§15.2) ---------------- */

  async recover(): Promise<{ failed: string[]; unreadable: string[] }> {
    const failed: string[] = [];
    const unreadable: string[] = [];
    const names = await readdir(this.opts.execDir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const goalId = name.slice(0, -".json".length);
      if (!SAFE_ID.test(goalId)) continue;
      let rec: ExecRecord;
      try {
        rec = JSON.parse(await readFile(join(this.opts.execDir, name), "utf8")) as ExecRecord;
        if (!rec || rec.goalId !== goalId || !Array.isArray(rec.events)) throw new Error("bad record");
      } catch {
        unreadable.push(goalId);
        continue;
      }
      rec.dropped = rec.dropped ?? 0;
      const live: LiveGoal = { rec, engine: null, done: Promise.resolve(), finish: () => {} };
      this.goals.set(goalId, live);
      if (rec.status !== "running") continue;
      // it was running when the core died: no engine can resume it, so the
      // outcome is a failed result the initiator's attach can pick up
      const ev: RaoEvent = {
        protocol: PROTOCOL_VERSION,
        kind: "result",
        goalId,
        ts: Date.now(),
        data: {
          status: "failed",
          code: ErrorCode.ExecutorRestarted,
          summary: `${ErrorCode.ExecutorRestarted}: the executor restarted before the goal finished`,
          steps: [], artifacts: [], assumptions: [], steerNotes: [],
          metrics: { stepAttempts: 0, retries: 0, durationMs: Date.now() - (rec.startedMs ?? Date.now()) },
        },
      };
      rec.events.push(ev);
      rec.status = "failed";
      rec.exitCode = 1;
      rec.finishedMs = Date.now();
      await this.persist(live);
      failed.push(goalId);
    }
    return { failed, unreadable };
  }

  /* ---------------- frames from the server ---------------- */

  handleFrame(msg: Record<string, unknown>): void {
    const cmd = msg.cmd;
    if (cmd === "goal") {
      this.handleGoal((msg.goal ?? {}) as Record<string, unknown>);
    } else if (cmd === "inject") {
      this.handleInject(msg);
    } else if (cmd === "status") {
      this.handleStatus(msg);
    } else if (cmd === "attach") {
      this.handleAttach(msg);
    }
  }

  private handleGoal(goal: Record<string, unknown>): void {
    const goalId = typeof goal.goalId === "string" ? goal.goalId : "";
    const initiatorId = typeof goal.initiatorId === "string" ? goal.initiatorId : null;
    if (!SAFE_ID.test(goalId)) {
      this.log("warn", "goal frame without a usable goalId", { initiatorId });
      return;
    }
    const existing = this.goals.get(goalId);
    if (existing) {
      // dedupe (§6.4): a running goal is accepted again and stays subscribed
      // on the same link; a finished one is answered with its terminal state
      this.opts.send({ type: "goal_accepted", goalId, initiatorId });
      if (existing.rec.status !== "running") {
        this.replay(existing);
        this.opts.send({
          type: "goal_status", goalId, status: existing.rec.status,
          exit: existing.rec.exitCode ?? 0,
        });
      }
      return;
    }
    const verdict = this.opts.policy.validate(goal, initiatorId);
    if (!verdict.ok) {
      this.log("warn", "goal rejected", { goalId, initiatorId, code: verdict.code, reason: verdict.reason });
      this.opts.send({ type: "goal_rejected", goalId, code: verdict.code, reason: verdict.reason });
      return;
    }
    const rec: ExecRecord = {
      goalId,
      initiatorId,
      goal: verdict.goal as unknown as Record<string, unknown>,
      status: "running",
      exitCode: null,
      events: [],
      dropped: 0,
      startedMs: Date.now(),
      finishedMs: null,
    };
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const live: LiveGoal = { rec, engine: null, done, finish };
    this.goals.set(goalId, live);
    void this.persist(live);
    this.opts.send({ type: "goal_accepted", goalId, initiatorId });

    let engine: { inject(obj: Record<string, unknown>): void; run(): Promise<number> };
    try {
      const Engine = GoalEngine as new (
        g: unknown,
        o: Record<string, unknown>,
      ) => { inject(o: Record<string, unknown>): void; run(): Promise<number> };
      engine = new Engine(verdict.goal, {
        sink: (ev: RaoEvent) => this.onEvent(live, ev),
        stateDir: this.opts.execDir,
        env: this.opts.env ?? undefined,
      });
    } catch (err) {
      this.onEvent(live, this.errorEvent(goalId, `executor could not start the engine: ${String(err)}`));
      this.finishGoal(live, 1);
      return;
    }
    live.engine = engine;
    void (async () => {
      let code = 1;
      try {
        code = await engine.run();
      } catch (err) {
        this.log("error", "engine crash", { goalId, error: String(err) });
        this.onEvent(live, this.errorEvent(goalId, `executor engine crash: ${String(err)}`));
        code = 1;
      }
      this.finishGoal(live, code);
    })();
  }

  private errorEvent(goalId: string, message: string): RaoEvent {
    return {
      protocol: PROTOCOL_VERSION, kind: "error", goalId, ts: Date.now(),
      data: { message, fatal: true },
    };
  }

  private onEvent(live: LiveGoal, ev: RaoEvent): void {
    const rec = live.rec;
    const seq = rec.dropped + rec.events.length + 1;
    rec.events.push(ev);
    if (rec.events.length > LIMITS.eventBuffer) {
      const cut = rec.events.length - LIMITS.eventBuffer;
      rec.events.splice(0, cut);
      rec.dropped += cut;
    }
    if (ev.kind === "result") {
      const status = (ev.data as Record<string, unknown>)?.status;
      if (typeof status === "string") rec.status = status as ExecStatus;
    }
    this.opts.send({ type: "event", goalId: rec.goalId, event: ev, seq });
  }

  private finishGoal(live: LiveGoal, exitCode: number): void {
    const rec = live.rec;
    rec.exitCode = exitCode;
    rec.finishedMs = Date.now();
    // a goal that ended without a result event is a failure
    if (!rec.events.some((e) => e.kind === "result")) rec.status = "failed";
    live.engine = null;
    void this.persist(live).then(() => {
      this.opts.send({ type: "goal_status", goalId: rec.goalId, status: rec.status, exit: exitCode });
      live.finish();
    });
  }

  private handleInject(msg: Record<string, unknown>): void {
    const goalId = String(msg.goalId ?? "");
    const ack = msg.ack;
    const live = this.goals.get(goalId);
    if (!live) {
      this.opts.send({ type: "receipt", goalId, ack, queued: "dropped", reason: "unknown goalId" });
      return;
    }
    if (live.rec.status !== "running" || !live.engine) {
      this.opts.send({ type: "receipt", goalId, ack, queued: "dropped", reason: "goal already finished" });
      return;
    }
    try {
      live.engine.inject((msg.payload ?? {}) as Record<string, unknown>);
      this.opts.send({ type: "receipt", goalId, ack, queued: "delivered" });
    } catch (err) {
      this.opts.send({
        type: "receipt", goalId, ack, queued: "dropped", reason: String((err as Error)?.message ?? err),
      });
    }
  }

  private handleStatus(msg: Record<string, unknown>): void {
    const goalId = String(msg.goalId ?? "");
    const live = this.goals.get(goalId);
    if (!live) {
      this.opts.send({ type: "error", goalId, message: "unknown goalId" });
      return;
    }
    this.opts.send({
      type: "goal_snapshot", goalId, status: live.rec.status,
      exit: live.rec.exitCode ?? 0, events: live.rec.events.slice(-50),
    });
  }

  private handleAttach(msg: Record<string, unknown>): void {
    const goalId = String(msg.goalId ?? "");
    const live = this.goals.get(goalId);
    if (!live) {
      this.opts.send({ type: "error", goalId, message: "unknown goalId" });
      return;
    }
    this.opts.send({
      type: "attached", goalId,
      initiatorId: live.rec.initiatorId, status: live.rec.status,
    });
    this.replay(live);
    if (live.rec.status !== "running") {
      this.opts.send({
        type: "goal_status", goalId, status: live.rec.status, exit: live.rec.exitCode ?? 0,
      });
    }
  }

  /** every buffered event, in order, with its sequence number */
  private replay(live: LiveGoal): void {
    const rec = live.rec;
    for (let i = 0; i < rec.events.length; i++) {
      this.opts.send({
        type: "event", goalId: rec.goalId, event: rec.events[i], seq: rec.dropped + i + 1,
      });
    }
  }

  /* ---------------- control ---------------- */

  runningIds(): string[] {
    return [...this.goals.values()].filter((g) => g.rec.status === "running").map((g) => g.rec.goalId);
  }

  /** drain: ask every running goal to cancel and wait for them to settle */
  async cancelAll(reason: string, timeoutMs = 10_000): Promise<void> {
    const running = [...this.goals.values()].filter((g) => g.rec.status === "running");
    for (const g of running) {
      try { g.engine?.inject({ type: "cancel", reason }); } catch { /* finishing */ }
    }
    if (!running.length) return;
    await Promise.race([
      Promise.all(running.map((g) => g.done)),
      new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.()),
    ]);
  }

  /** wait until every pending state write is on disk */
  async flush(): Promise<void> {
    await Promise.all([...this.writes.values()]);
  }

  private persist(live: LiveGoal): Promise<void> {
    const rec = live.rec;
    const file = join(this.opts.execDir, `${rec.goalId}.json`);
    const body = JSON.stringify(rec);
    const prev = this.writes.get(rec.goalId) ?? Promise.resolve();
    const next = prev.then(async () => {
      try {
        await writeFileAtomic(file, body);
      } catch (err) {
        this.log("error", "exec record write failed", { goalId: rec.goalId, error: String(err) });
      }
    });
    this.writes.set(rec.goalId, next);
    return next;
  }
}
