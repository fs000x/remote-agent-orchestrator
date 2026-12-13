/**
 * Orchestrator core: goal lifecycle, global/per-device concurrency slots,
 * budget enforcement (fail-closed, orchestrator-side backstop), event-mirror
 * reconcile, RunStore persistence, collect aggregation.
 *
 * Ported from src/rao/orchestrator.py (v0.11.1) with identical semantics:
 *  - LLM decides, deterministic code enforces;
 *  - terminal states are sticky (first decision wins; late RESULT ignored);
 *  - enforcement decides the state BEFORE force-cancel;
 *  - daemon mode reconnects and dedupes replayed events by seq.
 *
 * v2 (DESIGN-V2 §15): a core is a long-lived process, so a goal record is
 * written at dispatch and on every state change, a restarted core re-attaches
 * the goals it left running instead of losing them, in-memory history is
 * bounded, and a draining core refuses new work.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  ErrorCode,
  LIMITS,
  PROTOCOL_VERSION,
  DispatchedGoalSchema,
  GoalSchema,
  RaoError,
  isTerminalState,
  RunState,
  type DispatchedGoal,
  type RaoEvent,
  type RunStateValue,
} from "./protocol.js";
import type { DeviceRecord, DeviceRegistry } from "./devices.js";
import { writeFileAtomic } from "./core/jsonfile.js";

/* ------------------------------------------------------------------ *
 * Result contract (RDA -> orchestrator, `result` event payload)
 * ------------------------------------------------------------------ */
export interface RunResult {
  status: "success" | "partial" | "failed" | "timeout" | "cancelled";
  summary: string;
  steps: Array<Record<string, unknown>>;
  artifacts: Array<Record<string, unknown>>;
  assumptions: string[];
  steerNotes: Array<Record<string, unknown>>;
  metrics: { stepAttempts: number; retries: number; durationMs: number };
}

export function emptyResult(
  status: RunResult["status"],
  summary: string,
  stepAttempts = 0,
  durationMs = 0,
): RunResult {
  return {
    status,
    summary,
    steps: [],
    artifacts: [],
    assumptions: [],
    steerNotes: [],
    metrics: { stepAttempts, retries: 0, durationMs },
  };
}

/* ------------------------------------------------------------------ *
 * Channel + transport abstractions (fake-able in tests)
 * ------------------------------------------------------------------ */
export interface GoalChannel {
  goalId: string;
  /** ordered event buffer (replayed from seq 0 after daemon reconnect) */
  events: RaoEvent[];
  /** per-event daemon seq (null when the transport cannot number them) */
  event_seqs: Array<number | null>;
  stderr_text: string[];
  exit_code: number | null;
  killed: boolean;
  supports_resume: boolean;
  /** resolve when an event exists at index >= since; [null, since] on timeout */
  waitEvent(since: number, timeoutMs: number): Promise<[RaoEvent | null, number]>;
  /** send steer/cancel into the live session; false when undeliverable */
  writeLine(obj: Record<string, unknown>): Promise<boolean> | boolean;
  alive(): boolean;
  kill(): void;
  close(): void;
  /** null when still running after timeoutMs */
  waitExit(timeoutMs: number): Promise<number | null>;
}

export interface Transport {
  openSession(
    goalId: string,
    device: DeviceRecord,
    goal: DispatchedGoal,
  ): Promise<GoalChannel>;
  /** daemon-mode reconnect: replays the goal's buffered events */
  openResumeSession?(goalId: string, device: DeviceRecord): Promise<GoalChannel>;
  /** false when openResumeSession exists but can never work for this device
   *  (a spawn-only transport, say). Recovery then fails the goal at once
   *  instead of retrying for its whole budget. */
  canResume?(device: DeviceRecord): boolean;
  /** idempotent runtime preparation (provision compares codeHash) */
  provision?(device: DeviceRecord): Promise<unknown>;
  /** control-plane steer/cancel on a fresh connection (immune to bridge state) */
  steer?(device: DeviceRecord, goalId: string, payload: Record<string, unknown>): Promise<boolean>;
  /** authoritative event buffer (mirror reconcile at finalize); null = unknown */
  goalEvents?(device: DeviceRecord, goalId: string): Promise<RaoEvent[] | null>;
}

/* ------------------------------------------------------------------ *
 * RunStore: atomic json-per-goal persistence + report history/diff
 * ------------------------------------------------------------------ */

/** who dispatched a goal (MCP clientInfo name and session id). Shown and
 *  filterable, never enforced — clients on one machine share their goals. */
export interface GoalOrigin {
  client: string;
  session: string;
}

/** one goal as it lives in state/goals/<goalId>.json. A non-terminal record
 *  is what restart recovery reads (DESIGN-V2 §15.1), so records are written
 *  at dispatch and on every state change; the event stream is written once,
 *  at terminal — meanwhile the executor's buffer is the source of truth. */
export interface GoalRecord {
  goal: DispatchedGoal;
  /** identity only: no credential of the device ever reaches the record */
  device: { id: string; host?: string; user?: string };
  state: RunStateValue;
  error: string | null;
  result: RunResult | null;
  events: RaoEvent[];
  stderrTail: string[];
  dispatchedMs: number;
  finishedMs: number | null;
  updatedAt: number;
  origin: GoalOrigin | null;
}

const GoalRecordSchema = z.object({
  goal: DispatchedGoalSchema,
  device: z.object({
    id: z.string().min(1),
    host: z.string().optional(),
    user: z.string().optional(),
  }),
  state: RunState,
  error: z.string().nullable().optional(),
  result: z.unknown().nullable().optional(),
  events: z.array(z.unknown()).optional(),
  stderrTail: z.array(z.string()).optional(),
  dispatchedMs: z.number(),
  finishedMs: z.number().nullable().optional(),
  updatedAt: z.number().optional(),
  origin: z.object({ client: z.string(), session: z.string() }).nullable().optional(),
});

/** ids name files, so they are restricted to safe file-name characters */
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

function parseRecord(raw: Record<string, unknown>): GoalRecord | null {
  const r = GoalRecordSchema.safeParse(raw);
  if (!r.success) return null; // behaves as missing (Python parity)
  const d = r.data;
  return {
    goal: d.goal,
    device: d.device,
    state: d.state,
    error: d.error ?? null,
    result: (d.result ?? null) as RunResult | null,
    events: (d.events ?? []) as RaoEvent[],
    stderrTail: d.stderrTail ?? [],
    dispatchedMs: d.dispatchedMs,
    finishedMs: d.finishedMs ?? null,
    updatedAt: d.updatedAt ?? d.dispatchedMs,
    origin: d.origin ?? null,
  };
}

export class RunStore {
  readonly goalsDir: string;
  readonly reportsDir: string;
  readonly dagsDir: string;

  /** one directory for everything (the v1 layout), or the v2 split */
  constructor(dir: string | { goals: string; reports: string; dags: string }) {
    if (typeof dir === "string") {
      this.goalsDir = this.reportsDir = this.dagsDir = dir;
    } else {
      this.goalsDir = dir.goals;
      this.reportsDir = dir.reports;
      this.dagsDir = dir.dags;
    }
  }

  async save(run: GoalRun): Promise<void> {
    await this.saveRecord(run.goalId, run.record());
  }

  async saveRecord(goalId: string, rec: GoalRecord): Promise<void> {
    if (!SAFE_ID.test(goalId)) {
      throw new RaoError(ErrorCode.InvalidMessage, `unsafe goalId: ${goalId}`);
    }
    await writeFileAtomic(join(this.goalsDir, `${goalId}.json`), JSON.stringify(rec));
  }

  /** raw record; null when absent, unreadable or not a goal record at all */
  async load(goalId: string): Promise<Record<string, unknown> | null> {
    if (!SAFE_ID.test(goalId)) return null;
    try {
      const raw = await readFile(join(this.goalsDir, `${goalId}.json`), "utf8");
      return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null; // corrupt record behaves as missing (Python parity)
    }
  }

  loadRecord(goalId: string): Promise<GoalRecord | null> {
    return this.load(goalId).then((raw) => (raw ? parseRecord(raw) : null));
  }

  /** every goal record on disk; unreadable files are reported, never thrown */
  async listGoalRecords(): Promise<{ records: GoalRecord[]; unreadable: string[] }> {
    const names = await readdir(this.goalsDir).catch(() => []);
    const records: GoalRecord[] = [];
    const unreadable: string[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const goalId = name.slice(0, -".json".length);
      const rec = await this.loadRecord(goalId);
      if (rec) records.push(rec);
      else unreadable.push(goalId);
    }
    return { records, unreadable };
  }

  /* -- reports (history & diff) ------------------------------------------ */
  async listReports(): Promise<Array<Record<string, unknown>>> {
    await mkdir(this.reportsDir, { recursive: true });
    // 按 (时间戳, 同毫秒序号) 排序——文件名字典序会把 -1 后缀排到
    // 无后缀之前（'-' < '.'），同毫秒写入的两份报告顺序颠倒，
    // 导致 diff 取到错误的基线。
    const names = (await readdir(this.reportsDir))
      .filter((n) => n.startsWith("report-") && n.endsWith(".json"))
      .sort(compareReportNames);
    const out: Array<Record<string, unknown>> = [];
    for (const name of names) {
      try {
        const data = JSON.parse(await readFile(join(this.reportsDir, name), "utf8")) as Record<string, unknown>;
        out.push({
          file: name,
          generatedMs: data.generatedMs,
          successCount: data.successCount,
          failCount: data.failCount,
          goals: Array.isArray(data.matrix) ? data.matrix.length : 0,
        });
      } catch { /* skip unreadable */ }
    }
    return out;
  }

  async loadReport(name: string): Promise<Record<string, unknown>> {
    if (name.includes("/") || name.includes("\\") || name.includes("..")) {
      throw new RaoError(ErrorCode.InvalidMessage, "report name must be a bare filename");
    }
    const path = join(this.reportsDir, name);
    try {
      return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RaoError(ErrorCode.GoalNotFound, `no such report: ${name}`);
      }
      throw err;
    }
  }

  async saveReport(report: Record<string, unknown>): Promise<string> {
    await mkdir(this.reportsDir, { recursive: true });
    // collision-safe name: two saves may land in the same millisecond
    let path = join(this.reportsDir, `report-${Date.now()}.json`);
    for (let n = 1; existsSync(path); n++) {
      path = join(this.reportsDir, `report-${Date.now()}-${n}.json`);
    }
    await writeFileAtomic(path, JSON.stringify(report, null, 1));
    return path;
  }

  async saveDag(dag: DagRun): Promise<string> {
    return this.saveDagSnapshot(dag.snapshot());
  }

  async saveDagSnapshot(snap: Record<string, unknown>): Promise<string> {
    const dagId = String(snap.dagId ?? "");
    if (!SAFE_ID.test(dagId)) {
      throw new RaoError(ErrorCode.InvalidMessage, `unsafe dagId: ${dagId}`);
    }
    const path = join(this.dagsDir, `dag-${dagId}.json`);
    await writeFileAtomic(path, JSON.stringify(snap, null, 1));
    return path;
  }

  async loadDagSnapshot(dagId: string): Promise<Record<string, unknown> | null> {
    if (!SAFE_ID.test(dagId)) return null;
    try {
      return JSON.parse(
        await readFile(join(this.dagsDir, `dag-${dagId}.json`), "utf8"),
      ) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** Diff two report dicts by goalId; includes regressions. */
  static diffReports(
    base: Record<string, unknown>,
    newer: Record<string, unknown>,
  ): Record<string, unknown> {
    const index = (rep: Record<string, unknown>) => {
      const m = new Map<string, Record<string, unknown>>();
      for (const row of (rep.matrix ?? []) as Array<Record<string, unknown>>) {
        m.set(String(row.goalId), row);
      }
      return m;
    };
    const ia = index(base);
    const ib = index(newer);
    const changes: Array<Record<string, unknown>> = [];
    for (const gid of [...new Set([...ia.keys(), ...ib.keys()])].sort()) {
      const sa = ia.get(gid)?.status;
      const sb = ib.get(gid)?.status;
      if (sa !== sb) {
        changes.push({
          goalId: gid,
          from: sa ?? "(absent)",
          to: sb ?? "(absent)",
          summary: (ib.get(gid) ?? ia.get(gid))?.summary,
        });
      }
    }
    return {
      baseFile: base.reportFile,
      newerFile: newer.reportFile,
      counts: {
        base: { success: base.successCount, fail: base.failCount },
        newer: { success: newer.successCount, fail: newer.failCount },
      },
      changed: changes,
      regressions: changes.filter(
        (c) => ["success", "partial"].includes(String(c.from)) &&
          !["success", "partial", "(absent)"].includes(String(c.to)),
      ),
    };
  }
}

/* ------------------------------------------------------------------ *
 * GoalRun
 * ------------------------------------------------------------------ */
const KILL_GRACE_MS = 5_000;
const PUMP_SLICE_MS = 1_000;
/** a state change that is not terminal reaches the disk at most this late */
const PERSIST_DELAY_MS = 1_000;

const RESULT_STATE: Record<string, RunStateValue> = {
  success: "done",
  partial: "done",
  failed: "failed",
  timeout: "timeout",
  cancelled: "cancelled",
};

const UNASK_KINDS = ["progress", "milestone", "step_result", "recon", "warning"];

/** one line of a goal's history for local subscribers (SSE), numbered per
 *  goal so a reconnecting client can resume after the last seq it saw */
export interface RunLogEntry {
  seq: number;
  /** "done": the run is final and its record is on disk */
  type: "state" | "event" | "done";
  state?: RunStateValue;
  event?: RaoEvent;
}

export class GoalRun {
  readonly goal: DispatchedGoal;
  readonly device: DeviceRecord;
  readonly orch: Orchestrator;
  readonly goalId: string;
  state: RunStateValue = "queued";
  error: string | null = null;
  result: RunResult | null = null;
  chan: GoalChannel | null = null;
  readonly dispatchedMs: number;
  readonly deadlineMs: number;
  /** wall-clock time the terminal state was decided */
  finishedMs: number | null = null;
  readonly origin: GoalOrigin | null;
  cancelRequested = false;
  finalized = false;
  attemptCount = 0;
  slotAcquired = false;
  private lastSeq = 0;
  private readonly wake = new EventEmitter();
  /** state changes and events since dispatch, oldest first, bounded */
  readonly log: RunLogEntry[] = [];
  /** restart recovery: re-attach until this time, with no attempt limit */
  private recoverUntilMs: number | null = null;
  /** pending delayed record write, and the per-run write chain (order) */
  persistTimer: NodeJS.Timeout | null = null;
  persistChain: Promise<void> = Promise.resolve();
  readonly thread: Promise<void>;

  constructor(
    goal: DispatchedGoal,
    device: DeviceRecord,
    orch: Orchestrator,
    origin: GoalOrigin | null = null,
    resume: {
      dispatchedMs: number;
      error: string | null;
      state: RunStateValue;
      /** the executor is not consulted: the outcome is decided at once */
      decide?: string;
    } | null = null,
  ) {
    this.goal = goal;
    this.device = device;
    this.orch = orch;
    this.goalId = goal.goalId;
    this.origin = origin;
    this.dispatchedMs = resume?.dispatchedMs ?? Date.now();
    const timeout = goal.constraints?.timeoutMs ?? LIMITS.goalTimeoutMs;
    // the goal's own deadline survives a core restart: time spent waiting for
    // the core to come back is time spent on the goal
    this.deadlineMs = this.dispatchedMs + timeout;
    if (resume?.decide !== undefined) {
      this.state = resume.state;
      this.thread = this.decideLoop(resume.decide).catch(() => {});
      return;
    }
    if (resume) {
      this.state = resume.state;
      this.error = resume.error;
      this.recoverUntilMs = Date.now() + orch.recoveryBudgetMs;
      this.thread = this.recoverLoop().catch(() => {});
      return;
    }
    // mirrors Python: the run loop starts with the run object
    this.thread = this.runLoop().catch(() => {});
  }

  /** A goal the previous core left non-terminal on disk (DESIGN-V2 §15.1).
   *  It is never re-dispatched — the executor already has it, or finished
   *  it: the run re-attaches and the executor replays what happened. */
  static resume(rec: GoalRecord, device: DeviceRecord, orch: Orchestrator): GoalRun {
    return new GoalRun(rec.goal, device, orch, rec.origin, {
      dispatchedMs: rec.dispatchedMs,
      error: rec.error,
      state: rec.state,
    });
  }

  /** A goal left non-terminal by a restart that cannot be recovered: it was
   *  never dispatched, or its device is gone. Decided here, without the
   *  executor, so the client gets a definite answer instead of a goal that
   *  hangs or, worse, runs twice. */
  static abandon(rec: GoalRecord, why: string, orch: Orchestrator): GoalRun {
    return new GoalRun(rec.goal, { id: rec.device.id }, orch, rec.origin, {
      dispatchedMs: rec.dispatchedMs,
      error: rec.error,
      state: rec.state,
      decide: why,
    });
  }

  private async decideLoop(why: string): Promise<void> {
    this.error = why;
    this.setState("failed");
    await this.finalize();
  }

  /** the goal as it is persisted */
  record(): GoalRecord {
    const terminal = isTerminalState(this.state);
    return {
      goal: this.goal,
      device: { id: this.device.id, host: this.device.host, user: this.device.user },
      state: this.state,
      error: this.error,
      result: this.result,
      // the event stream is written once, at terminal
      events: terminal ? (this.chan?.events ?? []) : [],
      stderrTail: (this.chan?.stderr_text ?? []).slice(-100),
      dispatchedMs: this.dispatchedMs,
      finishedMs: terminal ? (this.finishedMs ?? Date.now()) : null,
      updatedAt: Date.now(),
      origin: this.origin,
    };
  }

  /* ---------------- lifecycle ---------------- */

  private async runLoop(): Promise<void> {
    try {
      await this.orch.withSlot(this, async () => {
        if (this.cancelRequested) {
          this.result = emptyResult("cancelled", "cancelled before start");
          this.setState("cancelled");
          return;
        }
        this.setState("running");
        // point of no return: from here the goal may reach the executor, so
        // "running" is on disk before anything is sent — a record that says
        // "queued" after a crash was therefore never dispatched
        await this.orch.persistNow(this);
        if (this.orch.transport.provision) {
          await this.orch.transport.provision(this.device);
        }
        try {
          this.chan = await this.orch.transport.openSession(
            this.goalId,
            this.device,
            this.goal,
          );
        } catch (err) {
          if (err instanceof RaoError) {
            this.error = `${err.code}: ${err.message}`;
            this.setState("failed");
            return;
          }
          throw err;
        }
        if (this.cancelRequested) {
          this.chan.close();
          this.result = emptyResult("cancelled", "cancelled at session start");
          this.setState("cancelled");
          return;
        }
        if (this.chan.supports_resume) await this.pumpDaemon();
        else await this.pumpSpawn();
      });
    } catch (err) {
      this.error = `orchestrator error: ${String(err)}`;
      this.setState("failed");
    } finally {
      await this.finalize();
    }
  }

  /** restart recovery: re-attach (never re-dispatch) and continue pumping */
  private async recoverLoop(): Promise<void> {
    try {
      await this.orch.withSlot(this, async () => {
        const t = this.orch.transport;
        if (!t.openResumeSession || t.canResume?.(this.device) === false) {
          this.error = "this transport cannot re-attach goals; the result is unknown";
          this.setState("failed");
          return;
        }
        // pumpDaemon starts with no channel: its first round is the attach
        await this.pumpDaemon();
      });
    } catch (err) {
      this.error = `orchestrator error: ${String(err)}`;
      this.setState("failed");
    } finally {
      await this.finalize();
    }
  }

  /** spawn mode: single blocking session, no resume */
  private async pumpSpawn(): Promise<void> {
    const chan = this.chan;
    if (!chan) throw new RaoError(ErrorCode.InternalError, "no channel");
    const silenceMs =
      this.goal.constraints?.eventSilenceMs ?? LIMITS.eventSilenceMs;
    let idx = 0;
    let lastEventMs = Date.now();
    for (;;) {
      const [ev, newIdx] = await chan.waitEvent(idx, PUMP_SLICE_MS);
      const now = Date.now();
      if (ev) {
        idx = newIdx;
        lastEventMs = now;
        this.noteEvent(ev);
        if (this.applyEvent(ev)) return;
      }
      // enforcement backstop (sticky decisions made BEFORE force-cancel)
      if (await this.enforceBudget(now)) return;
      if (now - lastEventMs > silenceMs) {
        this.setState("failed");
        await this.forceCancel("event silence watchdog");
        return;
      }
      if (chan.exit_code !== null && idx >= chan.events.length) break;
    }
    // exited without a result event
    const cancelled = chan.killed || this.cancelRequested;
    this.result = emptyResult(
      cancelled ? "cancelled" : "failed",
      `RDA exited (code=${chan.exit_code}) without a result event`,
      this.attemptCount,
      Date.now() - this.dispatchedMs,
    );
    this.setState(cancelled ? "cancelled" : "failed");
  }

  /** daemon mode: reconnect + attach on loss, replayed events deduped by seq */
  private async pumpDaemon(): Promise<void> {
    const silenceMs =
      this.goal.constraints?.eventSilenceMs ?? LIMITS.eventSilenceMs;
    let attempt = 0;
    for (;;) {
      let idx = 0;
      let lastEventMs = Date.now();
      try {
        for (;;) {
          const chan = this.chan;
          if (!chan) {
            throw new RaoError(ErrorCode.TransportLost, "channel missing");
          }
          const [ev, newIdx] = await chan.waitEvent(idx, PUMP_SLICE_MS);
          const now = Date.now();
          if (ev) {
            idx = newIdx;
            const seq = chan.event_seqs[idx - 1] ?? null;
            if (seq !== null && seq <= this.lastSeq) continue; // replayed dup
            if (seq !== null) this.lastSeq = seq;
            lastEventMs = now;
            this.noteEvent(ev);
            if (this.applyEvent(ev)) return;
          }
          if (await this.enforceBudget(now)) return;
          if (!chan.alive() && ev === null) {
            throw new RaoError(ErrorCode.TransportLost, "link lost");
          }
          if (now - lastEventMs > silenceMs) {
            this.setState("failed");
            await this.forceCancel("event silence watchdog");
            return;
          }
          // the executor is answering again: the restart recovery is over
          // and later link drops use the ordinary resume budget
          if (this.recoverUntilMs !== null) {
            this.recoverUntilMs = null;
            attempt = 0;
          }
        }
      } catch (err) {
        if (
          !(err instanceof RaoError && err.code === ErrorCode.TransportLost)
        ) {
          throw err;
        }
      }
      if (this.isTerminal() || this.cancelRequested) return;
      attempt++;
      if (this.recoverUntilMs !== null) {
        // restart recovery: a time budget, not an attempt count (§15.1). The
        // first try is immediate, then the backoff grows to 15 s.
        const backoff = Math.min(1_000 * Math.max(0, attempt - 1), 15_000);
        // an attempt that could only start after the budget is not started
        if (Date.now() >= this.recoverUntilMs || Date.now() + backoff >= this.recoverUntilMs) {
          this.setState("failed");
          // forceCancel records its reason as the error: pass the real one,
          // and tell the executor to stop in case it is running the goal
          await this.forceCancel(
            `recovery budget exhausted after ${fmtDuration(this.orch.recoveryBudgetMs)}: ` +
            "could not re-attach to the executor; the result is unknown",
          );
          return;
        }
        await this.pause(backoff);
      } else {
        if (attempt > this.orch.resumeMax) {
          this.error = `resume budget exhausted after ${attempt} attempts`;
          this.setState("failed");
          return;
        }
        await this.pause(Math.min(LIMITS.resumeBackoffMs * attempt, LIMITS.resumeBackoffCapMs));
      }
      if (!this.orch.transport.openResumeSession) continue;
      try {
        this.chan?.close();
        this.chan = await this.orch.transport.openResumeSession(
          this.goalId,
          this.device,
        );
      } catch (err) {
        if (err instanceof RaoError && err.code === ErrorCode.GoalNotFound) {
          // the executor says the goal is gone — it restarted or dropped it —
          // or nothing could ever attach it again. No retry helps, so this is
          // not reported as a link problem.
          this.error = `${err.message}; the result is unknown`;
          this.setState("failed");
          return;
        }
        /* next iteration retries */
      }
    }
  }

  /** an event reached the run: record it for local subscribers */
  private noteEvent(ev: RaoEvent): void {
    this.emitSafe("log", this.pushLog({ type: "event", event: ev }));
  }

  private pushLog(entry: Omit<RunLogEntry, "seq">): RunLogEntry {
    // seq counts every entry ever added, so it keeps growing across trims;
    // a client asking for a seq that was trimmed gets a snapshot instead
    const seq = (this.log[this.log.length - 1]?.seq ?? 0) + 1;
    const full: RunLogEntry = { seq, ...entry };
    this.log.push(full);
    if (this.log.length > LIMITS.eventBuffer) {
      this.log.splice(0, this.log.length - LIMITS.eventBuffer);
    }
    return full;
  }

  /** every state change and every event of this goal from now on, in order.
   *  Returns the unsubscribe. (SSE, UI, tests.) */
  subscribe(fn: (entry: RunLogEntry) => void): () => void {
    this.wake.on("log", fn);
    return () => { this.wake.off("log", fn); };
  }

  /** a subscriber must not be able to break the goal's pump */
  private emitSafe(event: string, arg: unknown): void {
    for (const fn of this.wake.listeners(event)) {
      try { fn(arg); } catch { /* subscriber bug */ }
    }
  }

  /** wait before the next attach, unless the goal is decided meanwhile
   *  (cancelled, or timed out by drain) — a 15 s backoff must not hold up
   *  a core that is stopping */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wake.off("log", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake.on("log", done);
    });
  }

  /** returns true when a terminal `result` event was applied */
  private applyEvent(ev: RaoEvent): boolean {
    const kind = ev.kind;
    if (kind === "ask") {
      this.setState("ask_waiting");
      return false;
    }
    if (UNASK_KINDS.includes(kind)) this.setState("running");
    if (
      kind === "progress" &&
      (ev.data as Record<string, unknown>)?.phase === "running"
    ) {
      this.attemptCount++;
    }
    if (kind === "result") {
      if (this.isTerminal()) return true; // deadline/cancel already decided
      this.result = ev.data as unknown as RunResult;
      this.setState(RESULT_STATE[this.result.status] ?? "failed");
      return true;
    }
    return false;
  }

  /** orchestrator-side backstop; true when it terminated the run.
   *  Awaits force-cancel so the decision (state + error) is complete
   *  before the pump returns and finalize synthesizes the result. */
  private async enforceBudget(now: number): Promise<boolean> {
    const maxSteps = this.goal.constraints?.maxSteps ?? LIMITS.maxSteps;
    if (this.attemptCount > maxSteps) {
      this.setState("timeout");
      await this.forceCancel(`BUDGET_EXCEEDED (orchestrator: steps>${maxSteps})`);
      return true;
    }
    if (now >= this.deadlineMs) {
      this.setState("timeout");
      await this.forceCancel("goal deadline exceeded (orchestrator)");
      return true;
    }
    return false;
  }

  /* ---------------- control ---------------- */

  async forceCancel(reason: string): Promise<void> {
    if (this.orch.transport.steer) {
      try {
        await this.orch.transport.steer(
          this.device,
          this.goalId,
          { type: "cancel", reason },
        );
      } catch {
        /* fall through to channel kill */
      }
    } else if (this.chan) {
      try {
        await this.chan.writeLine({ type: "cancel", reason });
      } catch {
        /* kill below */
      }
    }
    if (this.chan) {
      const exited = await this.chan.waitExit(KILL_GRACE_MS);
      if (exited === null) this.chan.kill();
    }
    this.error = reason;
  }

  setState(s: RunStateValue): void {
    if (isTerminalState(this.state)) return; // sticky: first decision wins
    // an event of a kind that maps to the current state ("running") is not a
    // change: the log records transitions, not restatements
    if (this.state === s) return;
    this.state = s;
    if (isTerminalState(s)) this.finishedMs = Date.now();
    this.emitSafe("log", this.pushLog({ type: "state", state: s }));
    // a terminal decision is on disk the moment it is made; anything else
    // follows within a second (DESIGN-V2 §15.1)
    this.orch.persist(this, isTerminalState(s));
  }

  isTerminal(): boolean {
    return isTerminalState(this.state);
  }

  async waitTerminal(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.isTerminal() && this.finalized) return true;
      if (Date.now() >= deadline) {
        return this.isTerminal() && this.finalized;
      }
      await sleep(50);
    }
  }

  async steer(
    message?: string,
    askId?: string,
    answer?: unknown,
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { type: "steer" };
    if (askId != null) {
      payload.askId = askId;
      payload.answer = answer;
    } else {
      payload.message = message;
    }
    // control-plane preferred (fresh connection, immune to bridge state)
    if (this.orch.transport.steer) {
      for (let attempt = 0; attempt < LIMITS.steerRetries; attempt++) {
        try {
          if (
            await this.orch.transport.steer(this.device, this.goalId, payload)
          ) {
            return true;
          }
        } catch {
          /* retry */
        }
        if (this.isTerminal()) return false;
        await sleep(1_000);
      }
      return false;
    }
    if (this.chan) return await this.chan.writeLine(payload);
    return false;
  }

  async cancel(reason = "user requested"): Promise<boolean> {
    if (this.isTerminal()) return false;
    this.cancelRequested = true;
    this.setState("cancelled"); // sticky: late RESULT won't override
    if (this.orch.transport.steer) {
      try {
        await this.orch.transport.steer(
          this.device,
          this.goalId,
          { type: "cancel", reason },
        );
      } catch {
        /* kill below */
      }
    } else if (this.chan) {
      try {
        await this.chan.writeLine({ type: "cancel", reason });
      } catch {
        /* kill below */
      }
    }
    if (this.chan) {
      const exited = await this.chan.waitExit(KILL_GRACE_MS);
      if (exited === null) this.chan.kill();
    }
    this.error = reason;
    return true;
  }

  snapshot(maxEvents = 50): Record<string, unknown> {
    return {
      goalId: this.goalId,
      deviceId: this.goal.deviceId,
      state: this.state,
      error: this.error,
      attemptCount: this.attemptCount,
      result: this.result,
      events: this.chan?.events.slice(-maxEvents) ?? [],
      stderrTail: this.chan?.stderr_text.slice(-20) ?? [],
      dispatchedMs: this.dispatchedMs,
      finishedMs: this.finishedMs,
      origin: this.origin,
    };
  }

  private async finalize(): Promise<void> {
    if (this.result === null) {
      const status: RunResult["status"] =
        this.state === "timeout"
          ? "timeout"
          : this.state === "cancelled"
            ? "cancelled"
            : this.state === "done"
              ? "success"
              : "failed";
      this.result = emptyResult(
        status,
        this.error ?? "run ended without a result event",
        this.attemptCount,
        Date.now() - this.dispatchedMs,
      );
    }
    // event-mirror reconcile from the daemon's authoritative buffer
    if (this.orch.transport.goalEvents && this.chan) {
      try {
        const evs = await this.orch.transport.goalEvents(
          this.device,
          this.goalId,
        );
        if (evs && evs.length > this.chan.events.length) {
          this.chan.events = evs;
          this.chan.event_seqs = evs.map((_, i) => i + 1);
        }
      } catch {
        /* best effort */
      }
    }
    this.chan?.close();
    await this.orch.persistNow(this);
    this.finalized = true;
    // last entry of the log: tells a stream subscriber there is no more
    this.emitSafe("log", this.pushLog({ type: "done", state: this.state }));
    this.emitSafe("finalized", this.state);
    this.orch.sweep();
  }
}

function fmtDuration(ms: number): string {
  return ms >= 10_000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------------------------------------------ *
 * Orchestrator
 * ------------------------------------------------------------------ */
export interface DispatchEntry {
  goalId: string;
  deviceId: string;
  state: RunStateValue;
}

/* ------------------------------------------------------------------ *
 * Cross-device goal DAG: nodes dispatch in topological order; a node
 * starts only when its dependencies satisfy the policy (DESIGN.md §11.3).
 * ------------------------------------------------------------------ */
export const DAG_POLICIES = ["success", "lenient"] as const;
export type DagPolicy = (typeof DAG_POLICIES)[number];
const DAG_POLL_MS = 300;

interface DagNodeRec {
  key: string;
  deviceId: string;
  goal: Record<string, unknown>;
  goalId: string | null;
  state: "pending" | "queued" | "running" | "done" | "failed" | "timeout" | "cancelled" | "skipped";
  status: string | null;
  reason: string | null;
  run: GoalRun | null;
}

export class DagRun {
  readonly dagId: string;
  readonly policy: DagPolicy;
  readonly edges: Array<[string, string]>;
  readonly nodes = new Map<string, DagNodeRec>();
  private readonly deps = new Map<string, string[]>();
  private readonly orch: Orchestrator;
  readonly dispatchedMs = Date.now();
  finishedMs: number | null = null;
  /** the scheduler stopped before every node was dispatched (core restart,
   *  drain): dispatched nodes finish as single goals, the rest are skipped */
  interrupted = false;
  readonly thread: Promise<void>;

  constructor(
    dagId: string,
    nodes: Array<{ key: string; deviceId: string; goal: Record<string, unknown> }>,
    edges: Array<[string, string]>,
    policy: DagPolicy,
    orch: Orchestrator,
    /** recorded on every goal the DAG dispatches */
    readonly origin: GoalOrigin | null = null,
  ) {
    this.dagId = dagId;
    this.policy = policy;
    this.orch = orch;
    for (const n of nodes) {
      this.nodes.set(n.key, {
        key: n.key, deviceId: n.deviceId, goal: n.goal,
        goalId: null, state: "pending", status: null, reason: null, run: null,
      });
    }
    this.edges = edges.map((e) => [e[0], e[1]]);
    for (const [frm, to] of this.edges) {
      const arr = this.deps.get(to) ?? [];
      arr.push(frm);
      this.deps.set(to, arr);
    }
    this.thread = this.schedule().catch(() => {});
  }

  /* -- graph helpers ------------------------------------------------------ */
  private depStatusOk(dep: DagNodeRec): boolean {
    if (this.policy === "lenient") {
      return dep.status === "success" || dep.status === "partial";
    }
    return dep.status === "success";
  }

  /** all nodes transitively depending on any key in `keys` */
  private downstream(keys: string[]): Set<string> {
    const out = new Set<string>();
    const frontier = [...keys];
    while (frontier.length) {
      const k = frontier.pop()!;
      for (const [frm, to] of this.edges) {
        if (frm === k && !out.has(to)) {
          out.add(to);
          frontier.push(to);
        }
      }
    }
    return out;
  }

  /* -- scheduler ------------------------------------------------------------ */
  private async schedule(): Promise<void> {
    try {
      for (;;) {
        let progressed = false;
        const terminal = ["failed", "timeout", "cancelled", "skipped"];
        // 1. propagate failures to downstream (transitive skip)
        const failedKeys = [...this.nodes.values()]
          .filter((n) => terminal.includes(n.state))
          .map((n) => n.key);
        for (const k of this.downstream(failedKeys)) {
          const n = this.nodes.get(k)!;
          if (n.state === "pending") {
            n.state = "skipped";
            // name the actual failed dependency (Python referenced the
            // skipped node itself — pure diagnostics, improved here)
            const badDep =
              (this.deps.get(k) ?? []).find(
                (d) => terminal.includes(this.nodes.get(d)!.state),
              ) ?? k;
            n.reason = `dependency ${badDep} did not succeed`;
            progressed = true;
          }
        }
        // 2. policy-violating deps: skip pending nodes whose deps are all
        //    terminal but at least one status violates the policy
        const allTerminal = ["done", ...terminal];
        for (const n of this.nodes.values()) {
          if (n.state !== "pending") continue;
          const deps = this.deps.get(n.key) ?? [];
          if (deps.length &&
              deps.every((d) => allTerminal.includes(this.nodes.get(d)!.state))) {
            const bad = deps.filter(
              (d) => !this.depStatusOk(this.nodes.get(d)!));
            if (bad.length) {
              const badKey = bad[0]!;
              n.state = "skipped";
              n.reason =
                `dependency ${badKey} status=${this.nodes.get(badKey)!.status} violates policy=${this.policy}`;
              progressed = true;
            }
          }
        }
        // 3. launch ready nodes — none once the core is draining: a DAG does
        //    not survive a restart, so what was not dispatched never runs
        if (this.orch.draining) {
          for (const n of this.nodes.values()) {
            if (n.state !== "pending") continue;
            n.state = "skipped";
            n.reason = "core draining before dispatch";
            this.interrupted = true;
            progressed = true;
          }
        } else {
          for (const n of this.nodes.values()) {
            if (n.state !== "pending") continue;
            const deps = this.deps.get(n.key) ?? [];
            const ready = !deps.length || deps.every(
              (d) => this.nodes.get(d)!.state === "done" &&
                this.depStatusOk(this.nodes.get(d)!));
            if (ready) {
              const g = { ...n.goal, goalId: randomUUID(), deviceId: n.deviceId };
              const [d] = this.orch.dispatch([n.deviceId], g, this.origin);
              if (d) {
                n.goalId = d.goalId;
                n.state = "queued";
                n.run = this.orch.getRun(d.goalId) ?? null;
                progressed = true;
              }
            }
          }
        }
        // 4. refresh terminal nodes
        for (const n of this.nodes.values()) {
          if ((n.state === "queued" || n.state === "running") && n.run) {
            if (n.run.isTerminal() && n.run.finalized) {
              n.state = n.run.state === "done" ? "done" : n.run.state as DagNodeRec["state"];
              n.status = n.run.result?.status ?? null;
              progressed = true;
            } else if (n.state === "queued") {
              n.state = "running";
            }
          }
        }
        if ([...this.nodes.values()].every(
          (n) => ["done", ...terminal].includes(n.state),
        )) {
          break;
        }
        // the snapshot is on disk from dispatch on: it is what a restarted
        // core reads to mark the DAG interrupted
        if (progressed) await this.persist();
        else await sleep(DAG_POLL_MS);
      }
    } catch (err) {
      // scheduler bug: fail remaining pending nodes
      for (const n of this.nodes.values()) {
        if (["pending", "queued", "running"].includes(n.state)) {
          n.state = "failed";
          n.reason = `dag scheduler error: ${String(err)}`;
        }
      }
    } finally {
      this.finishedMs = Date.now();
      await this.persist();
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.orch.runStore.saveDag(this);
    } catch { /* persistence is best-effort; the run result is already decided */ }
  }

  snapshot(): Record<string, unknown> {
    return {
      dagId: this.dagId,
      policy: this.policy,
      edges: this.edges,
      dispatchedMs: this.dispatchedMs,
      finishedMs: this.finishedMs,
      interrupted: this.interrupted,
      nodes: [...this.nodes.values()].map((n) => ({
        key: n.key, deviceId: n.deviceId, goalId: n.goalId,
        state: n.state, status: n.status, reason: n.reason,
      })),
    };
  }
}

/** report-<stamp>.json / report-<stamp>-<seq>.json 的时序比较器 */
export function compareReportNames(a: string, b: string): number {
  const key = (name: string): [number, number] => {
    const m = /^report-(\d+)(?:-(\d+))?\.json$/.exec(name);
    if (!m) return [Number.MAX_SAFE_INTEGER, 0];
    return [Number(m[1]), m[2] ? Number(m[2]) : 0];
  };
  const [sa, qa] = key(a);
  const [sb, qb] = key(b);
  return sa !== sb ? sa - sb : qa - qb;
}

export class Orchestrator {
  readonly registry: DeviceRegistry;
  readonly transport: Transport;
  readonly runsDir: string;
  readonly maxConcurrentGoals: number;
  readonly resumeMax: number;
  /** time a goal interrupted by a core restart gets to be re-attached (§15.1) */
  readonly recoveryBudgetMs: number;
  readonly runStore: RunStore;
  readonly runs = new Map<string, GoalRun>();
  readonly dags = new Map<string, DagRun>();
  /** set by drain: dispatch is refused with CORE_DRAINING (retryable) while
   *  running goals are waited for, then cancelled by the core (§15.4) */
  draining = false;
  private readonly persistErrors: ((err: unknown) => void) | undefined;
  private readonly runsMaxTerminal: number;
  private readonly runsRetentionMs: number;

  constructor(opts: {
    registry: DeviceRegistry;
    transport: Transport;
    /** one directory for goals, reports and DAGs (v1 layout) */
    runsDir?: string;
    /** v2 layout: state/goals, state/reports, state/dags */
    store?: { goals: string; reports: string; dags: string };
    maxConcurrentGoals?: number;
    resumeMax?: number;
    recoveryBudgetMs?: number;
    runsMaxTerminal?: number;
    runsRetentionMs?: number;
    onPersistError?: (err: unknown) => void;
  }) {
    this.registry = opts.registry;
    this.transport = opts.transport;
    this.runsDir = opts.runsDir ?? join(process.cwd(), "runs");
    this.maxConcurrentGoals =
      opts.maxConcurrentGoals ?? LIMITS.globalConcurrency;
    this.resumeMax = opts.resumeMax ?? LIMITS.resumeAttempts;
    this.recoveryBudgetMs = opts.recoveryBudgetMs ?? LIMITS.recoveryBudgetMs;
    this.runsMaxTerminal = opts.runsMaxTerminal ?? LIMITS.runsMaxTerminal;
    this.runsRetentionMs = opts.runsRetentionMs ?? LIMITS.runsRetentionMs;
    this.persistErrors = opts.onPersistError;
    this.runStore = opts.store
      ? new RunStore(opts.store)
      : new RunStore(this.runsDir);
  }

  /* ---------------- persistence ---------------- */

  /** Write a run's record: now, or at most PERSIST_DELAY_MS later. The
   *  record of a goal that is not running any more is all a restarted core
   *  has, so a failed write is reported and the goal is not affected. */
  persist(run: GoalRun, immediate = false): void {
    if (!immediate) {
      if (run.persistTimer) return;
      run.persistTimer = setTimeout(() => {
        run.persistTimer = null;
        void this.persistNow(run);
      }, PERSIST_DELAY_MS);
      run.persistTimer.unref?.();
      return;
    }
    void this.persistNow(run);
  }

  /** write now; never rejects. Writes of one run are chained so an older
   *  snapshot can never overwrite a newer one. */
  persistNow(run: GoalRun): Promise<void> {
    if (run.persistTimer) {
      clearTimeout(run.persistTimer);
      run.persistTimer = null;
    }
    run.persistChain = run.persistChain.then(async () => {
      try {
        await this.runStore.save(run);
      } catch (err) {
        this.persistErrors?.(err);
      }
    });
    return run.persistChain;
  }

  /** Bound the in-memory history (DESIGN-V2 §15.5): a finished run or DAG
   *  is dropped after `runsRetentionMs`, or sooner once more than
   *  `runsMaxTerminal` are held. The disk record stays; `lookup` and
   *  `collect` fall back to it. Returns how many entries were dropped. */
  sweep(now = Date.now()): number {
    // eligible = finished AND its final record is on disk. A run is
    // `finalized` only after that write; a DAG sets finishedMs in its own
    // final write's finally-block, one tick earlier at most.
    interface Finished {
      finishedMs: number | null;
      finalized?: boolean;
    }
    let dropped = 0;
    const evictFrom = (map: Map<string, Finished>) => {
      const finished = [...map.entries()]
        .filter(([, r]) => r.finishedMs !== null && r.finalized !== false)
        .sort((a, b) => a[1].finishedMs! - b[1].finishedMs!);
      let over = finished.length - this.runsMaxTerminal;
      for (const [id, r] of finished) {
        const expired = now - r.finishedMs! > this.runsRetentionMs;
        if (!expired && over <= 0) continue;
        if (map.delete(id)) dropped++;
        over--;
      }
    };
    evictFrom(this.runs);
    evictFrom(this.dags);
    return dropped;
  }

  /* ---------------- slots ---------------- */

  private deviceInflight(deviceId: string): number {
    let n = 0;
    for (const run of this.runs.values()) {
      if (
        run.goal.deviceId === deviceId &&
        run.slotAcquired &&
        !run.isTerminal()
      ) {
        n++;
      }
    }
    return n;
  }

  private globalInflight(): number {
    let n = 0;
    for (const run of this.runs.values()) {
      if (run.slotAcquired && !run.isTerminal()) n++;
    }
    return n;
  }

  /** @internal — GoalRun acquires its concurrency slot through this */
  async withSlot(
    run: GoalRun,
    fn: () => Promise<void>,
  ): Promise<void> {
    const perDevice =
      this.registry.get(run.goal.deviceId)?.maxConcurrentGoals ??
      LIMITS.deviceConcurrency;
    for (;;) {
      if (
        run.cancelRequested ||
        run.isTerminal() ||
        (this.globalInflight() < this.maxConcurrentGoals &&
          this.deviceInflight(run.goal.deviceId) < perDevice)
      ) {
        break;
      }
      await sleep(50);
    }
    if (run.cancelRequested || run.isTerminal()) {
      // never took a slot; the callback emits the cancelled result
      await fn();
      return;
    }
    run.slotAcquired = true;
    try {
      await fn();
    } finally {
      run.slotAcquired = false;
    }
  }

  /* ---------------- dispatch ---------------- */

  dispatch(deviceIds: string[], goal: unknown, origin: GoalOrigin | null = null): DispatchEntry[] {
    if (this.draining) {
      throw new RaoError(
        ErrorCode.CoreDraining,
        "core is draining (stopping); retry after it has restarted",
        true,
      );
    }
    if (!Array.isArray(deviceIds) || deviceIds.length === 0) {
      throw new RaoError(ErrorCode.InvalidMessage, "no target devices");
    }
    if (deviceIds.length > LIMITS.dispatchBatch) {
      throw new RaoError(
        ErrorCode.RateLimited,
        `dispatch batch exceeds limit (${deviceIds.length} > ${LIMITS.dispatchBatch})`,
      );
    }
    const parsed = GoalSchema.parse(goal);
    const base = { ...parsed, protocol: PROTOCOL_VERSION };
    const out: DispatchEntry[] = [];
    for (const deviceId of deviceIds) {
      const device = this.registry.require(deviceId);
      const g = DispatchedGoalSchema.parse({
        ...base,
        goalId: randomUUID(),
        deviceId,
      });
      const run = new GoalRun(g, device, this, origin);
      this.runs.set(g.goalId, run);
      // the record exists from the moment the goalId is handed out: a core
      // that dies right after still knows about the goal when it returns
      void this.persistNow(run);
      out.push({ goalId: g.goalId, deviceId, state: run.state });
    }
    return out;
  }

  /** A goal by id: live in memory, else its record on disk (a goal from an
   *  earlier core, or one whose finished run was swept). Same shape as
   *  GoalRun.snapshot, with `persisted` set when it came from disk. */
  async lookup(goalId: string): Promise<Record<string, unknown> | null> {
    const run = this.runs.get(goalId);
    if (run) return run.snapshot();
    const rec = await this.runStore.loadRecord(goalId);
    if (!rec) {
      // absent, or a record this version cannot read
      const raw = await this.runStore.load(goalId);
      return raw ? { goalId, state: raw.state, persisted: true, unreadable: true } : null;
    }
    const result = rec.result as RunResult | null;
    return {
      goalId,
      deviceId: rec.goal.deviceId,
      state: rec.state,
      error: rec.error,
      result,
      events: rec.events.slice(-50),
      stderrTail: rec.stderrTail.slice(-20),
      dispatchedMs: rec.dispatchedMs,
      finishedMs: rec.finishedMs,
      origin: rec.origin,
      persisted: true,
      // a terminal record written before finalize could carry no result yet
      summary: result?.summary ?? rec.error ?? undefined,
    };
  }

  /* ---------------- DAG dispatch (v0.2) ---------------- */

  dispatchDag(
    nodes: Array<{ key: string; deviceId: string; goal: unknown }>,
    edges: Array<[string, string]>,
    policy: DagPolicy = "success",
    origin: GoalOrigin | null = null,
  ): DagRun {
    if (this.draining) {
      throw new RaoError(
        ErrorCode.CoreDraining,
        "core is draining (stopping); retry after it has restarted",
        true,
      );
    }
    if (!DAG_POLICIES.includes(policy)) {
      throw new RaoError(
        ErrorCode.InvalidMessage,
        `policy must be one of ${DAG_POLICIES.join(",")}`,
      );
    }
    const keys = nodes.map((n) => n.key);
    if (!keys.length || new Set(keys).size !== keys.length) {
      throw new RaoError(
        ErrorCode.InvalidMessage,
        "RAO_DAG_INVALID: node keys must be non-empty and unique",
      );
    }
    const keyset = new Set(keys);
    for (const n of nodes) {
      if (!this.registry.get(n.deviceId)) {
        throw new RaoError(ErrorCode.DeviceNotFound, `unknown deviceId: ${n.deviceId}`);
      }
      const g = { protocol: PROTOCOL_VERSION, ...(n.goal as Record<string, unknown>) };
      const probe = DispatchedGoalSchema.safeParse({ ...g, goalId: "probe", deviceId: n.deviceId });
      if (!probe.success) {
        throw new RaoError(
          ErrorCode.InvalidMessage,
          `RAO_DAG_INVALID node '${n.key}': ${probe.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
    }
    for (const e of edges) {
      if (!Array.isArray(e) || e.length !== 2 ||
          !keyset.has(e[0]) || !keyset.has(e[1])) {
        throw new RaoError(ErrorCode.InvalidMessage, `RAO_DAG_INVALID edge: ${JSON.stringify(e)}`);
      }
      if (e[0] === e[1]) {
        throw new RaoError(ErrorCode.InvalidMessage, `RAO_DAG_INVALID self-edge: ${JSON.stringify(e)}`);
      }
    }
    // cycle detection (Kahn)
    const indeg = new Map<string, number>(keys.map((k) => [k, 0]));
    const adj = new Map<string, string[]>();
    for (const [frm, to] of edges) {
      indeg.set(to, (indeg.get(to) ?? 0) + 1);
      const arr = adj.get(frm) ?? [];
      arr.push(to);
      adj.set(frm, arr);
    }
    const queue = keys.filter((k) => indeg.get(k) === 0);
    let seen = 0;
    while (queue.length) {
      const k = queue.pop()!;
      seen++;
      for (const nxt of adj.get(k) ?? []) {
        const d = (indeg.get(nxt) ?? 0) - 1;
        indeg.set(nxt, d);
        if (d === 0) queue.push(nxt);
      }
    }
    if (seen !== keys.length) {
      throw new RaoError(ErrorCode.InvalidMessage, "RAO_DAG_INVALID: cycle detected");
    }
    const dagId = randomUUID();
    const dag = new DagRun(
      dagId,
      nodes.map((n) => ({
        key: n.key,
        deviceId: n.deviceId,
        goal: { protocol: PROTOCOL_VERSION, ...(n.goal as Record<string, unknown>) },
      })),
      edges,
      policy,
      this,
      origin,
    );
    this.dags.set(dagId, dag);
    return dag;
  }

  getDag(dagId: string): DagRun | undefined {
    return this.dags.get(dagId);
  }

  /** A DAG by id: the live run's snapshot, else the snapshot on disk */
  async dagSnapshot(dagId: string): Promise<Record<string, unknown> | null> {
    const live = this.dags.get(dagId);
    if (live) return live.snapshot();
    return this.runStore.loadDagSnapshot(dagId);
  }

  /* ---------------- restart recovery (DESIGN-V2 §15.1) ---------------- */

  /** Pick up what a previous core left behind. A goal that was running is
   *  re-attached — never re-dispatched, the executor already has it; one
   *  that never left this machine ("queued") is failed, since nobody will
   *  ever run it. A DAG does not survive a restart: its dispatched nodes are
   *  recovered as single goals, the rest are marked skipped.
   *
   *  Safe to call again: a goal already picked up is skipped, a DAG already
   *  marked is left alone. With `deferUnknown`, a goal whose device is not
   *  in the directory yet is left on disk for a later pass — the node
   *  directory of a core that starts before its server answers fills in
   *  later, and the device is not "gone" just because the link is down. */
  async recover(opts: { deferUnknown?: boolean } = {}): Promise<{
    resumed: string[]; failed: string[]; deferred: string[];
    unreadable: string[]; dagsInterrupted: number;
  }> {
    const out = {
      resumed: [] as string[], failed: [] as string[], deferred: [] as string[],
      unreadable: [] as string[], dagsInterrupted: 0,
    };
    const { records, unreadable } = await this.runStore.listGoalRecords();
    // exist but cannot be read by this version: left alone and reported
    out.unreadable.push(...unreadable);
    for (const rec of records) {
      const goalId = rec.goal.goalId;
      if (isTerminalState(rec.state) || this.runs.has(goalId)) continue;
      if (rec.state === "queued") {
        const run = GoalRun.abandon(rec,
          "core restarted before this goal was dispatched; dispatch it again with a fresh operationId", this);
        this.runs.set(goalId, run);
        await run.thread;
        out.failed.push(goalId);
        continue;
      }
      const device = this.registry.get(rec.device.id);
      if (!device) {
        if (opts.deferUnknown) {
          out.deferred.push(goalId);
          continue;
        }
        const run = GoalRun.abandon(rec,
          `device ${rec.device.id} is no longer configured; the result is unknown`, this);
        this.runs.set(goalId, run);
        await run.thread;
        out.failed.push(goalId);
        continue;
      }
      const run = GoalRun.resume(rec, device, this);
      this.runs.set(goalId, run);
      out.resumed.push(goalId);
    }
    out.dagsInterrupted = await this.recoverDags();
    return out;
  }

  /** Mark every DAG left unfinished as interrupted (§15.1). Dispatched nodes
   *  keep their state — their goals are recovered above — and nodes that were
   *  never dispatched become skipped. */
  private async recoverDags(): Promise<number> {
    const names = (await readdir(this.runStore.dagsDir).catch(() => []))
      .filter((n) => n.startsWith("dag-") && n.endsWith(".json"));
    let interrupted = 0;
    for (const name of names) {
      const dagId = name.slice("dag-".length, -".json".length);
      const snap = await this.runStore.loadDagSnapshot(dagId);
      if (!snap) continue;
      const nodes = (snap.nodes ?? []) as Array<Record<string, unknown>>;
      const open = (state: unknown) => state === "pending" || state === "queued" || state === "running";
      if (snap.finishedMs || !nodes.some((n) => open(n.state))) continue;
      for (const n of nodes) {
        if (n.state === "pending") {
          n.state = "skipped";
          n.reason = "core restarted before this node was dispatched";
        }
      }
      snap.interrupted = true;
      snap.finishedMs = Date.now();
      try {
        await this.runStore.saveDagSnapshot(snap);
        interrupted++;
      } catch { /* the next start tries again */ }
    }
    return interrupted;
  }

  /* ---------------- queries / control ---------------- */

  getRun(goalId: string): GoalRun | undefined {
    return this.runs.get(goalId);
  }

  runsForDevice(deviceId: string): GoalRun[] {
    return [...this.runs.values()].filter(
      (r) => r.goal.deviceId === deviceId,
    );
  }

  status(goalId: string): Record<string, unknown> {
    const run = this.runs.get(goalId);
    if (!run) {
      throw new RaoError(ErrorCode.GoalNotFound, `unknown goalId: ${goalId}`);
    }
    return run.snapshot();
  }

  async steerGoal(
    goalId: string,
    message?: string,
    askId?: string,
    answer?: unknown,
  ): Promise<boolean> {
    const run = this.runs.get(goalId);
    if (!run) {
      throw new RaoError(ErrorCode.GoalNotFound, `unknown goalId: ${goalId}`);
    }
    return run.steer(message, askId, answer);
  }

  async cancelGoal(
    goalId: string,
    reason = "user requested",
  ): Promise<boolean> {
    const run = this.runs.get(goalId);
    if (!run) {
      throw new RaoError(ErrorCode.GoalNotFound, `unknown goalId: ${goalId}`);
    }
    return run.cancel(reason);
  }

  /* ---------------- collect ---------------- */

  async collect(
    goalIds: string[],
    timeoutMs = 120_000,
  ): Promise<{
    generatedMs: number;
    matrix: Array<Record<string, unknown>>;
    successCount: number;
    failCount: number;
    reportFile: string;
  }> {
    const deadline = Date.now() + timeoutMs;
    const matrix: Array<Record<string, unknown>> = [];
    for (const goalId of goalIds) {
      const run = this.runs.get(goalId);
      if (!run) {
        // goal from an earlier process: fall back to the persisted record
        const rec = await this.runStore.load(goalId);
        if (rec) {
          const res = (rec.result ?? {}) as Record<string, unknown>;
          matrix.push({
            goalId,
            deviceId: ((rec.goal ?? {}) as Record<string, unknown>).deviceId,
            status: res.status ?? rec.state,
            summary: res.summary,
            steps: res.steps ?? [],
            artifacts: res.artifacts ?? [],
            assumptions: res.assumptions ?? [],
            steerNotes: res.steerNotes ?? [],
            metrics: res.metrics ?? {},
          });
        } else {
          matrix.push({
            goalId,
            status: "unknown",
            summary: "no such goalId (not running, not persisted)",
          });
        }
        continue;
      }
      await run.waitTerminal(Math.max(500, deadline - Date.now()));
      // a goal still under way when the wait runs out is "pending", not a
      // failure: the caller asks again (DESIGN-V2 §9.2)
      const settled = run.isTerminal();
      matrix.push({
        goalId,
        deviceId: run.goal.deviceId,
        status: settled ? (run.result?.status ?? run.state) : "pending",
        ...(settled ? {} : { runState: run.state }),
        summary: run.result?.summary ?? run.error,
        steps: run.result?.steps ?? [],
        artifacts: run.result?.artifacts ?? [],
        assumptions: run.result?.assumptions ?? [],
        steerNotes: run.result?.steerNotes ?? [],
        metrics: run.result?.metrics ?? {},
      });
    }
    const report: Record<string, unknown> = {
      generatedMs: Date.now(),
      matrix,
      successCount: matrix.filter((m) =>
        ["success", "partial"].includes(String(m.status)),
      ).length,
      failCount: matrix.filter(
        (m) => !["success", "partial", "unknown", "pending"].includes(String(m.status)),
      ).length,
      pendingCount: matrix.filter((m) => m.status === "pending").length,
    };
    try {
      report.reportFile = await this.runStore.saveReport(report);
    } catch {
      /* report persistence is best-effort */
    }
    return report as {
      generatedMs: number;
      matrix: Array<Record<string, unknown>>;
      successCount: number;
      failCount: number;
      reportFile: string;
    };
  }
}
