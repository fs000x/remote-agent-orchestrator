/**
 * Runtime engine tests (rda.mjs + protocol.mjs) — ported from the Python
 * tests/rda_local suite. Process-level tests drive the real CLI (goal on
 * stdin, events on stdout, injections on stdin); embedded tests drive
 * GoalEngine directly with a captured sink.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GoalEngine, EXIT_TIMEOUT, nativeClaudeTarget, quoteWindowsArg, runShell } from "../src/runtime/rda.mjs";

const RDA_PATH = fileURLToPath(new URL("../src/runtime/rda.mjs", import.meta.url));

/* ---------------- helpers ---------------- */

/** `afterMs` is either a delay or a promise that resolves when the injection
 *  should go out (e.g. once a file the goal creates appears) */
export interface Inject { afterMs: number | Promise<unknown>; line: string }

function runRda(
  goal: unknown,
  injections: Inject[] = [],
): Promise<{ events: any[]; stamps: number[]; exitCode: number | null }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RDA_PATH, "run-goal"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const events: any[] = [];
    /** when each event was received (ms since start) */
    const stamps: number[] = [];
    const timers: NodeJS.Timeout[] = [];
    let closed = false;
    let buf = "";
    child.stdout!.on("data", (c) => {
      buf += c.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          events.push(JSON.parse(line));
          stamps.push(Date.now() - t0);
        } catch { /* drop */ }
      }
    });
    child.stdin!.write(JSON.stringify(goal) + "\n");
    const fire = (inj: Inject): void => {
      if (closed || !child.stdin!.writable) return;
      child.stdin!.write(inj.line + "\n");
    };
    for (const inj of injections) {
      if (typeof inj.afterMs === "number") {
        timers.push(setTimeout(() => fire(inj), inj.afterMs));
      } else {
        void Promise.resolve(inj.afterMs).then(() => fire(inj));
      }
    }
    child.on("close", (code) => {
      closed = true;
      for (const t of timers) clearTimeout(t);
      resolve({ events, stamps, exitCode: code });
    });
  });
}

function kinds(events: any[]): string[] {
  return events.map((e) => e.kind);
}

function resultOf(events: any[]): any {
  return events.find((e) => e.kind === "result")?.data;
}

function mkGoal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol: "rao/1",
    goalId: "t-goal",
    deviceId: "local",
    objective: "test objective",
    constraints: { timeoutMs: 15000 },
    ...over,
  };
}

/* ---------------- harness ---------------- */

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-rda-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/* ---------------- process-level (wire protocol) ---------------- */

describe("rda.mjs: wire protocol", () => {
  it("success goal: started → progress → step_result → result(success), exit 0", async () => {
    const { events, exitCode } = await runRda(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{
          id: "s1", type: "shell", command: "echo marker-123",
          success: { exitCode: 0, stdoutContains: "marker-123" },
        }],
      },
    }));
    expect(kinds(events)).toEqual(["started", "progress", "step_result", "result"]);
    expect(resultOf(events).status).toBe("success");
    expect(resultOf(events).steps[0].status).toBe("ok");
    expect(resultOf(events).metrics.stepAttempts).toBe(1);
    expect(exitCode).toBe(0);
    // every event is protocol-tagged and sequenced by ts
    for (const ev of events) {
      expect(ev.protocol).toBe("rao/1");
      expect(ev.goalId).toBe("t-goal");
    }
  });

  it("failed required step → result(failed), exit 0 (exit code only signals timeout/cancel)", async () => {
    const { events, exitCode } = await runRda(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{ id: "s1", type: "shell", command: 'node -e "process.exit(3)"' }],
      },
    }));
    expect(resultOf(events).status).toBe("failed");
    expect(kinds(events)).toContain("error");
    expect(exitCode).toBe(0);
  });

  it("forbidden command pattern blocks the step", async () => {
    const { events } = await runRda(mkGoal({
      constraints: { timeoutMs: 15000, forbidden: ["rm -rf"] },
      plan: {
        planner: "main-agent",
        steps: [{ id: "s1", type: "shell", command: "echo rm -rf /" }],
      },
    }));
    expect(kinds(events)).toContain("warning");
    expect(resultOf(events).status).toBe("failed");
    const warn = events.find((e) => e.kind === "warning");
    expect(warn.data.message).toContain("forbidden");
  });

  it("retry then fallback success counts retries in metrics", async () => {
    const { events } = await runRda(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{
          id: "s1", type: "shell",
          command: "echo retry-bait",
          success: { exitCode: 0, stdoutContains: "never-matches" },
          retries: 1, retryBackoffMs: 100,
          fallbacks: [{ id: "fb1", type: "shell", command: "echo fallback-ok" }],
        }],
      },
    }));
    expect(resultOf(events).status).toBe("success");
    // fallback variant succeeded on its first attempt; the retry attempt
    // on the primary variant is counted in metrics.retries
    expect(resultOf(events).steps[0]).toMatchObject({
      status: "fallback_ok", attempts: 1,
    });
    expect(resultOf(events).metrics.retries).toBe(1);
  });

  it("artifact step collects existing files into result.artifacts", async () => {
    const f = join(dir, "out.txt");
    await writeFile(f, "payload");
    const { events } = await runRda(mkGoal({
      workspace: dir,
      plan: {
        planner: "main-agent",
        steps: [{ id: "a1", type: "artifact", paths: ["out.txt"] }],
      },
    }));
    expect(resultOf(events).status).toBe("success");
    expect(resultOf(events).artifacts).toHaveLength(1);
    expect(resultOf(events).artifacts[0].size).toBe(7);
  });

  it("invalid goal → RAO_GOAL_INVALID error event, exit 2", async () => {
    const { events, exitCode } = await runRda(mkGoal({
      protocol: "rao/9",
      plan: undefined,
    }));
    expect(events[0].kind).toBe("error");
    expect(events[0].data.message).toContain("RAO_GOAL_INVALID");
    expect(exitCode).toBe(2);
  });

  it("plan-less goal → recon → ask; steered plan executes", async () => {
    const steer = JSON.stringify({
      type: "steer",
      askId: "plan-req-1",
      answer: {
        plan: {
          planner: "main-agent",
          steps: [{ id: "p1", type: "shell", command: "echo steered-ok" }],
        },
      },
    });
    const { events, exitCode } = await runRda(mkGoal(), [
      { afterMs: 800, line: steer },
    ]);
    expect(kinds(events)).toContain("recon");
    expect(kinds(events)).toContain("ask");
    expect(resultOf(events).status).toBe("success");
    expect(resultOf(events).assumptions).toContain("plan received via steer at runtime");
    expect(exitCode).toBe(0);
  });

  it("cancel injection mid-goal → result(cancelled), exit 4", async () => {
    const { events, exitCode } = await runRda(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{
          id: "w1", type: "wait_file",
          path: join(dir, "never-appears"), timeoutMs: 9000,
        }],
      },
    }), [{ afterMs: 800, line: JSON.stringify({ type: "cancel", reason: "test" }) }]);
    expect(resultOf(events).status).toBe("cancelled");
    expect(exitCode).toBe(4);
  });

  it("ping injection → progress ping pong (long wait_file keeps engine alive)", async () => {
    const { events } = await runRda(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{
          id: "w1", type: "wait_file",
          path: join(dir, "nope"), timeoutMs: 3000,
        }],
      },
    }), [{ afterMs: 400, line: JSON.stringify({ type: "ping" }) }]);
    const pings = events.filter(
      (e) => e.kind === "progress" && e.data.ping === "pong");
    expect(pings.length).toBeGreaterThanOrEqual(1);
  });
});

/* ---------------- embedded engine (injection mechanics) ---------------- */

describe("GoalEngine embedded", () => {
  it("steer skip:s2 → s2 skipped → partial success", async () => {
    const events: any[] = [];
    const engine = new GoalEngine(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [
          { id: "s1", type: "shell", command: "echo one" },
          { id: "s2", type: "wait_file", path: join(dir, "nope"), timeoutMs: 8000 },
        ],
      },
    }) as any, { sink: (e) => events.push(e) });
    engine.inject({ type: "steer", message: "skip:s2" });
    const code = await engine.run();
    const res = events.find((e) => e.kind === "result").data;
    expect(res.status).toBe("partial");
    expect(res.summary).toContain("skipped optional");
    expect(res.steerNotes).toEqual([{ directive: "skip:s2" }]);
    expect(code).toBe(0);
  });

  it("budget exhausted (maxSteps=2, 3 steps) → timeout, exit EXIT_TIMEOUT", async () => {
    const events: any[] = [];
    const engine = new GoalEngine(mkGoal({
      constraints: { timeoutMs: 15000, maxSteps: 2 },
      plan: {
        planner: "main-agent",
        steps: [
          { id: "s1", type: "shell", command: "echo 1" },
          { id: "s2", type: "shell", command: "echo 2" },
          { id: "s3", type: "shell", command: "echo 3" },
        ],
      },
    }) as any, { sink: (e) => events.push(e) });
    const code = await engine.run();
    expect(code).toBe(EXIT_TIMEOUT);
    const res = events.find((e) => e.kind === "result").data;
    expect(res.status).toBe("timeout");
    expect(res.summary).toBe("step budget exhausted");
    expect(res.metrics.stepAttempts).toBe(2);
    expect(events.some(
      (e) => e.kind === "error" && e.data.message.includes("RAO_BUDGET_EXCEEDED"),
    )).toBe(true);
  });

  it("embedded inject cancel → cancelled", async () => {
    const events: any[] = [];
    const engine = new GoalEngine(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{
          id: "w1", type: "wait_file",
          path: join(dir, "nope"), timeoutMs: 8000,
        }],
      },
    }) as any, { sink: (e) => events.push(e) });
    setTimeout(() => engine.inject({ type: "cancel", reason: "embedded" }), 300);
    const code = await engine.run();
    expect(code).toBe(4);
    expect(events.find((e) => e.kind === "result").data.status).toBe("cancelled");
  });

  it("steer run: directive appends an extra optional step", async () => {
    const events: any[] = [];
    const engine = new GoalEngine(mkGoal({
      plan: {
        planner: "main-agent",
        steps: [{ id: "s1", type: "shell", command: "echo base" }],
      },
    }) as any, { sink: (e) => events.push(e) });
    engine.inject({ type: "steer", message: "run:echo extra-run-ok" });
    const code = await engine.run();
    expect(code).toBe(0);
    const res = events.find((e) => e.kind === "result").data;
    expect(res.status).toBe("success");
    expect(res.steerNotes).toEqual([{ directive: "run:echo extra-run-ok" }]);
    // 3 attempts total: base + running-phase event mapping = 2 steps executed
    expect(res.metrics.stepAttempts).toBeGreaterThanOrEqual(2);
    const extra = res.steps.find((s: any) => s.id === "steer-0");
    expect(extra.status).toBe("ok");
  });

  it("claude backend finds claude via the executor env snapshot, not only process.env.PATH", async () => {
    // a core started by launchd/systemd has a minimal PATH; the snapshot is
    // what makes `claude` (and other tools) findable. Simulate: PATH without
    // the fake bin dir, snapshot with it. (The fake CLI is a POSIX sh script.)
    if (process.platform === "win32") return;
    const { mkdirSync, chmodSync, writeFileSync } = await import("node:fs");
    const fakeBin = join(dir, "fakebin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeClaude = join(fakeBin, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\nprintf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"env-snapshot-ok\"}'\n");
    chmodSync(fakeClaude, 0o755);
    const events: any[] = [];
    const engine = new GoalEngine({
      protocol: "rao/1", goalId: "g-claude-env", deviceId: "x",
      objective: "reply ok", agent: "claude", workspace: dir,
    } as any, {
      sink: (e) => events.push(e),
      env: { PATH: fakeBin, ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}) },
    });
    const code = await engine.run();
    const res = events.find((e) => e.kind === "result")?.data;
    expect(res?.status).toBe("success");
    expect(String(res?.summary)).toContain("env-snapshot-ok");
    expect(code).toBe(0);
  });

  it("nativeClaudeTarget resolves the native claude.exe next to a Windows npm .cmd shim", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const npmDir = join(dir, "npm");
    const exe = join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    mkdirSync(join(npmDir, "node_modules", "@anthropic-ai", "claude-code", "bin"), { recursive: true });
    writeFileSync(exe, "");
    const shim = join(npmDir, "claude.cmd");
    writeFileSync(shim, "@echo off\r\n");
    expect(nativeClaudeTarget(shim)).toBe(exe);
    // .bat shims resolve the same way
    expect(nativeClaudeTarget(shim.replace(/\.cmd$/, ".bat"))).toBe(exe);
    // a non-shim path is left alone
    expect(nativeClaudeTarget(exe)).toBeNull();
    // a shim with no sibling native install is left alone
    const lone = join(dir, "lone", "claude.cmd");
    mkdirSync(join(dir, "lone"), { recursive: true });
    writeFileSync(lone, "");
    expect(nativeClaudeTarget(lone)).toBeNull();
  });

  it("quoteWindowsArg escapes quotes and trailing backslashes for cmd.exe command lines", () => {
    expect(quoteWindowsArg("claude")).toBe('"claude"');
    expect(quoteWindowsArg("C:\\Program Files\\claude.exe")).toBe('"C:\\Program Files\\claude.exe"');
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsArg("a\\")).toBe('"a\\\\"');
    expect(quoteWindowsArg('a\\"b')).toBe('"a\\\\\\"b"');
  });

  it("Windows: a .cmd claude shim with no sibling claude.exe runs through the cmd.exe fallback", async () => {
    if (process.platform !== "win32") return;
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const fakeBin = join(dir, "winbin");
    mkdirSync(fakeBin, { recursive: true });
    const js = join(fakeBin, "fake-claude.js");
    writeFileSync(js, "console.log(JSON.stringify({type:'result',subtype:'success',result:'cmd-fallback-ok'}));\n");
    writeFileSync(join(fakeBin, "claude.cmd"), `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);
    const events: any[] = [];
    const engine = new GoalEngine({
      protocol: "rao/1", goalId: "g-claude-cmd", deviceId: "x",
      objective: "reply ok", agent: "claude", workspace: dir,
    } as any, {
      sink: (e) => events.push(e),
      env: {
        ...process.env,
        PATH: `${fakeBin};${process.env.PATH ?? ""}`,
        PATHEXT: process.env.PATHEXT || ".EXE;.CMD;.BAT",
      },
    });
    const code = await engine.run();
    const res = events.find((e) => e.kind === "result")?.data;
    expect(res?.status).toBe("success");
    expect(String(res?.summary)).toContain("cmd-fallback-ok");
    expect(code).toBe(0);
  });

  it("goal deadline passes between steps → timeout", async () => {
    // deadline enforcement (like Python) happens at the top of the step
    // loop: quick successful steps until the wall clock passes the budget
    const events: any[] = [];
    const engine = new GoalEngine(mkGoal({
      constraints: { timeoutMs: 700 },
      plan: {
        planner: "main-agent",
        steps: [
          { id: "s1", type: "shell", command: 'node -e "setTimeout(()=>process.exit(0),250)"', success: { exitCode: 0 } },
          { id: "s2", type: "shell", command: 'node -e "setTimeout(()=>process.exit(0),250)"', success: { exitCode: 0 } },
          { id: "s3", type: "shell", command: 'node -e "setTimeout(()=>process.exit(0),250)"', success: { exitCode: 0 } },
          { id: "s4", type: "shell", command: 'node -e "setTimeout(()=>process.exit(0),250)"', success: { exitCode: 0 } },
        ],
      },
    }) as any, { sink: (e) => events.push(e) });
    const code = await engine.run();
    expect(code).toBe(3);
    const res = events.find((e) => e.kind === "result").data;
    expect(res.status).toBe("timeout");
    expect(res.summary).toBe("goal deadline exceeded");
  });
});

/* ---------------- process tree reclamation (v1.1.9 P0-8) ---------------- */

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleepMs(50);
  expect(pred(), what).toBe(true);
}

/** signal 0 = existence probe (ESRCH when the pid is gone) */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A script for the step to run: it starts a grandchild that inherits the
 *  step's stdout/stderr pipes, publishes the grandchild's pid, then blocks.
 *  While that grandchild lives, the engine's `close` event cannot fire — the
 *  situation in which a timed-out step used to hang the whole goal. The
 *  grandchild has a self-exit so a failing test never strands a process. */
async function writeSpawner(dir: string, name: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const gc = spawn(process.execPath,",
    "  ['-e', 'setTimeout(() => process.exit(0), 60000)'],",
    "  { stdio: ['ignore', process.stdout, process.stderr], windowsHide: true });",
    "writeFileSync(process.argv[2], String(gc.pid));",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n"));
  return file;
}

async function grandchildPid(pidFile: string): Promise<number> {
  const raw = await readFile(pidFile, "utf8");
  expect(raw.trim()).toMatch(/^\d+$/);
  return Number(raw.trim());
}

describe("process tree reclamation", () => {
  it("a timed-out step takes its whole tree with it: no orphan, goal reaches a terminal state", async () => {
    const pidFile = join(dir, "gc.pid");
    const script = await writeSpawner(dir, "spawner.cjs");
    const t0 = Date.now();
    const { events, exitCode } = await runRda(mkGoal({
      constraints: { timeoutMs: 30000, stepTimeoutMs: 1500 },
      plan: {
        planner: "main-agent",
        steps: [{
          id: "s1", type: "shell",
          command: `node "${script}" "${pidFile}"`,
        }],
      },
    }));
    // before: close never fired (the grandchild held the pipes) → no result at all
    const elapsed = Date.now() - t0;
    expect(resultOf(events)?.status).toBe("failed");
    expect(events.find((e) => e.kind === "step_result")?.data.reason).toBe("step timeout");
    expect(exitCode).toBe(0); // exit code only signals timeout/cancel
    expect(elapsed).toBeLessThan(12000);

    const pid = await grandchildPid(pidFile);
    await waitUntil(() => !isAlive(pid), 5000, "grandchild reclaimed");
  }, 40000);

  it("cancel during a running step terminates the tree instead of waiting the step out", async () => {
    const pidFile = join(dir, "gc.pid");
    const script = await writeSpawner(dir, "spawner.cjs");
    const t0 = Date.now();
    const pidKnown = (async () => {
      await waitUntil(() => existsSync(pidFile), 15000, "grandchild started");
      return grandchildPid(pidFile);
    })();
    const { events, exitCode } = await runRda(mkGoal({
      constraints: { timeoutMs: 60000, stepTimeoutMs: 60000 },
      plan: {
        planner: "main-agent",
        steps: [{
          id: "s1", type: "shell",
          command: `node "${script}" "${pidFile}"`,
        }],
      },
    }), [{
      // cancel only once the grandchild exists, whatever the machine's speed
      afterMs: pidKnown,
      line: JSON.stringify({ type: "cancel", reason: "test" }),
    }]);
    const elapsed = Date.now() - t0;
    expect(resultOf(events)?.status).toBe("cancelled");
    expect(exitCode).toBe(4);
    expect(elapsed).toBeLessThan(20000); // the step's own timeout is 60s

    const pid = await pidKnown;
    await waitUntil(() => !isAlive(pid), 5000, "grandchild reclaimed");
  }, 50000);

  it("runShell: abort() terminates the whole tree and reports it", async () => {
    const pidFile = join(dir, "gc.pid");
    const script = await writeSpawner(dir, "spawner.cjs");
    const t0 = Date.now();
    const res = await runShell(`node "${script}" "${pidFile}"`, {
      timeoutMs: 60000,
      abort: () => existsSync(pidFile),
    });
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(Date.now() - t0).toBeLessThan(15000);
    const pid = await grandchildPid(pidFile);
    await waitUntil(() => !isAlive(pid), 5000, "grandchild reclaimed");
  }, 40000);

  it("a step that exits but leaves a background process holding its pipes is settled on exit, not on close", async () => {
    // `server &` and friends: the shell is done, a descendant still owns
    // stdout/stderr. Before: close never came while it lived, so the step hung
    // until its timeout — and past it. Now the step is settled once the
    // process has exited (plus a short grace for close).
    const launcher = join(dir, "launcher.cjs");
    await writeFile(launcher, [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 8000)'],",
      "  { stdio: ['ignore', process.stdout, process.stderr], detached: true, windowsHide: true });",
      "process.exit(0);",
      "",
    ].join("\n"));
    const { events, stamps, exitCode } = await runRda(mkGoal({
      constraints: { timeoutMs: 30000, stepTimeoutMs: 30000 },
      plan: {
        planner: "main-agent",
        steps: [{
          id: "s1", type: "shell",
          command: `node "${launcher}"`,
          success: { exitCode: 0 },
        }],
      },
    }));
    expect(resultOf(events)?.status).toBe("success");
    expect(exitCode).toBe(0);
    // the result goes out about a second after the step's process exits; the
    // background process lives for 8s and used to hold the step for all of it
    const resultAt = stamps[events.findIndex((e) => e.kind === "result")];
    expect(resultAt).toBeLessThan(6000);
    expect(resultAt).toBeGreaterThan(900); // the grace path is what settled it
  }, 40000);
});
