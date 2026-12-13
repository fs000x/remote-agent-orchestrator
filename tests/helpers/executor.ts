/**
 * Test double for the executor side of a Transport: goals live in an
 * in-memory "executor" that outlives any core process of the test, so a
 * restarted core finds the goal's buffer where a real daemon keeps it.
 *
 *   const executor = new Executor();
 *   const orch = new Orchestrator({ transport: executor.transport(), … });
 *   const [d] = orch.dispatch(["d1"], goal);
 *   executor.goals.get(d.goalId)!.push("result", SUCCESS("done"));
 *
 * No network, no real ~/.rao (AGENTS.md §8).
 */
import {
  ErrorCode, RaoError, type RaoEvent,
} from "../../src/protocol.js";
import type { GoalChannel, Transport } from "../../src/orchestrator.js";

export class ExecGoal {
  events: RaoEvent[] = [];
  seqs: number[] = [];
  live = new Set<FakeChannel>();

  constructor(readonly goalId: string) {}

  /** the executor produced an event: every attached channel is woken */
  push(kind: RaoEvent["kind"], data: Record<string, unknown>): void {
    this.seqs.push(this.seqs.length + 1);
    this.events.push({ protocol: "rao/1", kind, goalId: this.goalId, ts: Date.now(), data });
    for (const ch of this.live) ch.wake();
  }
}

export class FakeChannel implements GoalChannel {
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

  /** catch up with the goal's buffer, delivering one event per waiter */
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

/** the executor, shared by every core process of a test */
export class Executor {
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
        // as the real daemon answers: dropped for a goal that already finished
        if (!g || g.events.some((e) => e.kind === "result")) return false;
        if (payload.type === "cancel") {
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

export const SUCCESS = (summary: string) => ({
  status: "success", summary,
  steps: [], artifacts: [], assumptions: [], steerNotes: [],
  metrics: { stepAttempts: 1, retries: 0, durationMs: 1 },
});

export function mkGoal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "rao/1",
    objective: "do the thing",
    agent: "builtin",
    plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi" }] },
    constraints: { timeoutMs: 15_000 },
    ...over,
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const { expect } = await import("vitest");
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(10);
  expect(pred(), what).toBe(true);
}
