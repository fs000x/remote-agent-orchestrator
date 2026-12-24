/**
 * RDA — Remote Device Agent (goal execution engine, v1). Node >= 18.
 *
 * Usage: node rda.mjs run-goal
 * Protocol: one JSON line (goal) on stdin, then JSON-line events on stdout;
 * further stdin lines are injections (steer/cancel/ping). See DESIGN.md §4/§9.
 *
 * ZERO dependencies: this file is deployed verbatim to remote devices
 * (alongside ./protocol.mjs); it must never import from the TypeScript src.
 *
 * Ported from src/rao/runtime/rda.py (v0.11.1) with identical wire behavior.
 */
import { spawn } from "node:child_process";
import {
  accessSync, constants as FS_CONSTANTS, existsSync, readdirSync,
  readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  DEFAULTS,
  KIND_ASK, KIND_ERROR, KIND_PROGRESS, KIND_RECON, KIND_RESULT,
  KIND_STARTED, KIND_STEP_RESULT, KIND_WARNING,
  PROTOCOL_VERSION, ST_CANCELLED, ST_FAILED, ST_PARTIAL, ST_SUCCESS,
  ST_TIMEOUT, commandViolatesForbidden, makeEvent, nowMs, stepEffectiveTimeout,
  validateGoal,
} from "./protocol.mjs";

export const RDA_VERSION = "0.1.0";
export const EXIT_OK = 0, EXIT_TIMEOUT = 3, EXIT_CANCELLED = 4, EXIT_ERROR = 1;
const POLL_INTERVAL_MS = 200;

function log(msg) {
  process.stderr.write(`[rda] ${msg}\n`);
}

function stdoutSink(ev) {
  process.stdout.write(JSON.stringify(ev) + "\n");
}

/* ------------------------------------------------------------------ *
 * shell runner (Python subprocess.run(shell=True, capture_output=True,
 * timeout=..., stdin=DEVNULL) equivalent)
 * ------------------------------------------------------------------ */
function shellInvocation(cmd) {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec || "cmd.exe";
    // cmd /S strips the first and last quote of the /c argument, so a command
    // that STARTS with a quoted path ("C:\Program Files\...") lost its
    // quotes and turned into C:\Program. Wrapping the whole command in one
    // more pair of quotes is the Node.js-documented way to pass it intact.
    return { file: comspec, args: ["/d", "/s", "/c", `"${cmd}"`], verbatim: true };
  }
  return { file: "/bin/sh", args: ["-c", cmd], verbatim: false };
}

/* ------------------------------------------------------------------ *
 * 进程树回收
 *
 * shell 步骤的子进程是 shell（cmd.exe /d /c 或 /bin/sh -c），真正干活的
 * 是它的后代。只杀 shell 会留下孤儿；Windows 上更糟：cmd.exe /c node …
 * 被杀后孙进程继续运行并持有继承来的 stdio 管道，子进程的 close 事件
 * 永不到来，步骤超时之后整个 goal 挂死。
 *   Windows: taskkill /PID <pid> /T /F（系统自带，按进程树终止）
 *   POSIX:   spawn 时 detached（自成进程组），kill(-pid) 终止整组
 * 父进程先于超时退出时，Windows 上无法再按树定位孤儿，所以也不无限等
 * close：exit 之后只给一小段宽限。
 * ------------------------------------------------------------------ */
/** exit 之后等待 stdio 关闭的宽限（后代仍持有管道时 close 不会来） */
const EXIT_GRACE_MS = 1000;
/** 发出终止之后等待进程退出的上限（taskkill 不可用等的兜底） */
const KILL_GRACE_MS = 5000;

/** spawn 选项：POSIX 上让子进程自成进程组，之后才能整组回收。
 *  （副作用：交互式终端的 Ctrl-C 不再传到步骤的子进程；引擎总是显式终止） */
function treeSpawnOptions(extra = {}) {
  return process.platform === "win32"
    ? extra
    : { ...extra, detached: true };
}

/** 终止 child 及其全部后代。幂等；child 已退出时静默返回。 */
export function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    // 树只能从还活着的根进程往下找：根已退出就无事可做（调用方不等 close）
    if (child.exitCode !== null || child.signalCode !== null) return;
    // /T 连同子树；/F 强制（GUI 进程不会被 WM_CLOSE 劝退）
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore", windowsHide: true,
    }).on("error", () => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL"); // 负 pid = 整个进程组
  } catch {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
  }
}

export function runShell(cmd, opts = {}) {
  const { cwd, timeoutMs = 120000, maxBuffer = 2 * 1024 * 1024, abort, env } = opts;
  return new Promise((resolve) => {
    const sh = shellInvocation(cmd);
    let child;
    try {
      child = spawn(sh.file, sh.args, treeSpawnOptions({
        cwd: cwd || undefined,
        env: env || undefined,
        stdio: ["ignore", "pipe", "pipe"], // DEVNULL stdin (B-series fix)
        windowsVerbatimArguments: sh.verbatim,
        windowsHide: true,
      }));
    } catch (err) {
      resolve({ returncode: -1, stdout: "", stderr: String(err), timedOut: false });
      return;
    }
    let out = Buffer.alloc(0);
    let errb = Buffer.alloc(0);
    let truncated = false;
    const collect = (buf, chunk) => {
      if (buf.length >= maxBuffer) { truncated = true; return buf; }
      return Buffer.concat([buf, chunk]);
    };
    child.stdout?.on("data", (c) => { out = collect(out, c); });
    child.stderr?.on("data", (c) => { errb = collect(errb, c); });
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let rc = null;
    let exitGrace = null;
    let killGrace = null;
    let abortIv = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(watcher);
      clearInterval(abortIv);
      clearTimeout(exitGrace);
      clearTimeout(killGrace);
      // 结果已定：后代若还在往这两个管道写（后台进程），不再缓冲
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      resolve({
        returncode: rc ?? -1,
        stdout: out.toString("utf8") + (truncated ? "\n[truncated]" : ""),
        stderr: errb.toString("utf8"),
        timedOut,
        aborted,
      });
    };
    let terminating = false;
    const terminate = () => {
      if (terminating) return; // the watcher and the abort poll may both fire
      terminating = true;
      killTree(child);
      // 兜底：终止没能让进程退出（taskkill 不可用等）也不能挂死
      killGrace = setTimeout(finish, KILL_GRACE_MS);
    };
    const watcher = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    if (typeof abort === "function") {
      // 取消不必等步骤自己结束或超时：abort() 一旦为真就整棵树终止
      abortIv = setInterval(() => {
        if (aborted || !abort()) return;
        aborted = true;
        terminate();
      }, 200);
      abortIv.unref?.();
    }
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(watcher);
      clearInterval(abortIv);
      clearTimeout(exitGrace);
      clearTimeout(killGrace);
      resolve({ returncode: -1, stdout: "", stderr: String(err), timedOut: false, aborted: false });
    });
    child.on("exit", (code) => {
      rc = code;
      // 后代可能仍在并持有 stdio 管道（后台进程继承了它们）：close 会一直
      // 不到。进程已退出，结果就已定，不再久等。
      exitGrace = setTimeout(finish, EXIT_GRACE_MS);
    });
    child.on("close", (code) => { rc = code ?? rc; finish(); });
  });
}

/* PATH scan (which) with Windows PATHEXT handling.
 * An explicit env (the executor's tool environment snapshot) wins over the
 * core's own process.env: a core started by launchd/systemd/Task Scheduler
 * has a minimal PATH and must still find the tools the snapshot recorded. */
function which(name, env = null) {
  const pathEnv = (env && typeof env.PATH === "string" ? env.PATH : process.env.PATH) || "";
  const extSrc = env && typeof env.PATHEXT === "string" ? env.PATHEXT : process.env.PATHEXT;
  const exts = process.platform === "win32"
    ? (extSrc || ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const d of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
    if (!d) continue;
    for (const ext of exts) {
      const cand = join(d, name + ext.toLowerCase());
      try {
        accessSync(cand, FS_CONSTANTS.X_OK);
        if (statSync(cand).isFile()) return cand;
      } catch { /* next */ }
    }
  }
  return null;
}

/** Windows npm installs a CLI as a `.cmd` shim in <prefix>\npm (the real
 *  executable lives under node_modules\@anthropic-ai\claude-code\bin).
 *  Node refuses to spawn `.cmd`/`.bat` without a shell — EINVAL — so prefer
 *  the native executable sitting next to the shim. Returns null when `bin`
 *  is not a shim or the native target does not exist. */
export function nativeClaudeTarget(bin) {
  try {
    if (!/\.(cmd|bat)$/i.test(bin)) return null;
    const exe = join(dirname(bin), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    return existsSync(exe) ? exe : null;
  } catch {
    return null;
  }
}

/** Quote one argument for a `cmd.exe /d /s /c` command line (CreateProcess /
 *  MSVCRT rules: backslashes before a quote are doubled, quotes escaped). */
export function quoteWindowsArg(arg) {
  const s = String(arg);
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      backslashes++;
      out += ch;
    } else if (ch === '"') {
      // already emits `backslashes` of them; total before the quote must be 2n+1
      out += "\\".repeat(backslashes + 1) + '"';
      backslashes = 0;
    } else {
      backslashes = 0;
      out += ch;
    }
  }
  // already emits n; total before the closing quote must be 2n
  out += "\\".repeat(backslashes);
  return `${out}"`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ------------------------------------------------------------------ *
 * GoalEngine
 * ------------------------------------------------------------------ */
export class GoalEngine {
  /**
   * @param goal validated goal object
   * @param opts.sink event sink (default stdout JSON lines) — daemon embeds
   *        its channel here; @param opts.stateDir runtime state directory
   */
  constructor(goal, opts = {}) {
    this.goal = goal;
    this.goalId = goal.goalId;
    this.constraints = goal.constraints ?? {};
    this.deadlineMs = nowMs() + Number(
      this.constraints.timeoutMs ?? DEFAULTS.timeoutMs);
    this.stepAttempts = 0;
    this.maxSteps = Number(this.constraints.maxSteps ?? DEFAULTS.maxSteps);
    this.sink = opts.sink ?? stdoutSink;
    this.stateDir = opts.stateDir ?? join(homedir(), ".rao");
    // tool environment snapshot / executor.env (DESIGN-V2 §13.5): every
    // child process of a step gets this environment when set
    this.env = opts.env ?? null;
    this.injections = []; // drained by pollInjections(); feed via inject()
    this.cancelled = false;
    this.cancelRequested = false; // a cancel is queued (not applied yet)
    this.timedOut = false;
    this.askResponses = new Map(); // askId -> answer payload
    this.steerNotes = [];          // free-text guidance, echoed in result
    this.skipIds = new Set();      // steer directive skip:<id>
    this.extraRuns = [];           // steer directive run:<command>
    this.assumptions = [];
    this.stepsReport = [];
    this.artifacts = [];
    this.totalRetries = 0;
    this.finalStatus = null;
    this.startedMs = nowMs();
    // engine-local cwd (Python used os.chdir, which is process-global and
    // races across concurrent goals hosted by the daemon)
    this.cwd = null;
  }

  /** programmatic injection feed (daemon mode / tests) */
  inject(obj) {
    // cancel 立刻可见：运行中的 shell 步骤靠它整树中止，不必等到下一次
    // pollInjections()（那要等步骤自己结束）
    if (obj?.type === "cancel") this.cancelRequested = true;
    this.injections.push(obj);
  }

  /* --- plumbing --- */
  emit(kind, data, extra = {}) {
    const ev = makeEvent(kind, this.goalId, data, extra);
    this.sink(ev);
    return ev;
  }

  deadlinePassed() {
    return nowMs() >= this.deadlineMs;
  }

  budgetLeft() {
    return this.stepAttempts < this.maxSteps;
  }

  /** Drain injections; returns false when the engine must stop. */
  pollInjections() {
    for (;;) {
      const inj = this.injections.shift();
      if (!inj) return true;
      const t = inj.type;
      if (t === "cancel") {
        this.cancelled = true;
        return false;
      }
      if (t === "ping") {
        this.emit(KIND_PROGRESS, { ping: "pong", stepAttempts: this.stepAttempts });
      } else if (t === "steer") {
        this.applySteer(inj);
      }
    }
  }

  applySteer(inj) {
    const askId = inj.askId;
    if (askId) {
      this.askResponses.set(askId, inj.answer);
      return;
    }
    const msg = inj.message;
    if (typeof msg !== "string" || !msg.trim()) return;
    const m = msg.trim();
    if (m.toLowerCase().startsWith("skip:")) {
      this.skipIds.add(m.slice(5).trim());
      this.steerNotes.push({ directive: m });
      return;
    }
    if (m.toLowerCase().startsWith("run:")) {
      this.extraRuns.push({
        id: `steer-${this.extraRuns.length}`,
        type: "shell",
        command: m.slice(4).trim(),
        optional: true,
      });
      this.steerNotes.push({ directive: m });
      return;
    }
    this.steerNotes.push({ message: m });
  }

  /* --- event wait --- */
  async waitAsk(askId, timeoutS) {
    const deadline = Date.now() + timeoutS * 1000;
    while (Date.now() < deadline) {
      if (this.askResponses.has(askId)) {
        const a = this.askResponses.get(askId);
        this.askResponses.delete(askId);
        return a;
      }
      if (!this.pollInjections()) return null;
      if (this.deadlinePassed()) {
        this.timedOut = true;
        return null;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    return null;
  }

  /* --- criteria --- */
  criteriaMet(step, res) {
    const crit = step.success ?? { exitCode: 0 };
    if ("exitCode" in crit && res.returncode !== crit.exitCode) return false;
    if ("stdoutContains" in crit && !(res.stdout || "").includes(crit.stdoutContains)) return false;
    if ("stderrContains" in crit && !(res.stderr || "").includes(crit.stderrContains)) return false;
    if ("fileExists" in crit) {
      const base = step.cwd || this.cwd || process.cwd();
      if (!existsSync(join(base, crit.fileExists))) return false;
    }
    return true;
  }

  collectArtifacts(step, res, attemptData) {
    const base = step.cwd || this.cwd || process.cwd();
    for (const rel of step.artifacts ?? []) {
      const p = join(base, rel);
      try {
        if (existsSync(p)) {
          this.artifacts.push({ path: p, size: statSync(p).size, stepId: step.id });
        }
      } catch { /* unreadable artifact skipped */ }
    }
    if (res) {
      const tail = (res.stdout || "").slice(-400);
      if (tail.trim()) attemptData.stdoutTail = tail;
      const errtail = (res.stderr || "").slice(-400);
      if (errtail.trim()) attemptData.stderrTail = errtail;
    }
  }

  /* --- step execution --- */
  async runStep(step) {
    const sid = step.id ?? "?";
    if (this.skipIds.has(sid)) {
      this.emit(KIND_STEP_RESULT, { stepId: sid, status: "skipped", reason: "steer skip directive" });
      const rep = { id: sid, status: "skipped" };
      this.stepsReport.push(rep);
      return rep;
    }
    const retries = Number(step.retries ?? 0);
    const backoff = Number(step.retryBackoffMs ?? DEFAULTS.retryBackoffMs);
    const variants = [[step, "ok"]].concat(
      (step.fallbacks ?? []).map((fb, i) => [fb, `fallback:${i}`]));
    let rep = { id: sid, status: "failed" };

    for (const [variant, vLabel] of variants) {
      const tries = vLabel.startsWith("fallback") ? 1 : retries + 1;
      for (let attempt = 1; attempt <= tries; attempt++) {
        if (this.cancelled || this.timedOut || !this.budgetLeft()) break;
        this.stepAttempts++;
        if (attempt > 1) this.totalRetries++;
        let attemptData = {
          stepId: sid, attempt, variant: vLabel, phase: "running",
        };
        this.emit(KIND_PROGRESS, attemptData);
        attemptData = { ...attemptData };
        const ok = await this.runVariant(variant, sid, attemptData);
        attemptData.phase = "done";
        attemptData.status = ok ? "ok" : "failed";
        this.emit(KIND_STEP_RESULT, attemptData);
        if (ok) {
          rep = {
            id: sid,
            status: vLabel === "ok" ? "ok" : "fallback_ok",
            variant: vLabel,
            attempts: attempt,
          };
          this.stepsReport.push(rep);
          return rep;
        }
        if (attempt < tries && !this.cancelled && !this.deadlinePassed()) {
          await sleep(backoff);
        }
      }
      if (this.cancelled || this.timedOut) break;
    }

    const optional = Boolean(step.optional);
    rep = { id: sid, status: optional ? "skipped" : "failed" };
    this.stepsReport.push(rep);
    this.emit(KIND_ERROR, {
      message: `step ${sid} ${optional ? "skipped (optional)" : "failed"}`,
      fatal: !optional,
    });
    return rep;
  }

  async runVariant(step, sid, attemptData) {
    const stype = step.type;
    const timeoutS = stepEffectiveTimeout(step, this.constraints);
    if (stype === "shell") {
      const cmd = step.command ?? "";
      const violated = commandViolatesForbidden(cmd, this.constraints.forbidden ?? []);
      if (violated) {
        attemptData.status = "failed";
        attemptData.reason = `forbidden command pattern: ${violated}`;
        this.emit(KIND_WARNING, { message: `step ${sid} blocked: matches forbidden ${JSON.stringify(violated)}` });
        return false;
      }
      const ws = this.goal.workspace;
      const base = step.cwd || (ws && existsSync(ws) ? ws : undefined);
      const res = await runShell(cmd, {
        cwd: base,
        timeoutMs: timeoutS,
        abort: () => this.cancelRequested,
        env: this.env || undefined,
      });
      if (res.aborted) this.pollInjections(); // apply the queued cancel now
      if (res.timedOut) {
        attemptData.reason = "step timeout";
        return false;
      }
      if (this.cancelled) {
        attemptData.reason = "cancelled during step";
        return false;
      }
      this.collectArtifacts(step, res, attemptData);
      return this.criteriaMet(step, res);
    }
    if (stype === "wait_file") {
      const path = step.path;
      const deadline = Date.now() + timeoutS;
      while (Date.now() < deadline) {
        if (existsSync(path)) return true;
        if (!this.pollInjections() || this.cancelled) {
          attemptData.reason = "cancelled while waiting";
          return false;
        }
        await sleep(500);
      }
      attemptData.reason = `wait_file timeout: ${path}`;
      return false;
    }
    if (stype === "artifact") {
      const base = step.cwd || this.goal.workspace || ".";
      const missing = (step.paths ?? [])
        .filter((p) => !existsSync(join(base, p)));
      if (missing.length) {
        attemptData.reason = `missing artifacts: ${missing.join(", ")}`;
        return false;
      }
      for (const p of step.paths ?? []) {
        const full = join(base, p);
        try {
          this.artifacts.push({ path: full, size: statSync(full).size, stepId: sid });
        } catch { /* unreadable artifact skipped */ }
      }
      return true;
    }
    log(`unknown step type ${JSON.stringify(stype)}`);
    return false;
  }

  /* --- ask step --- */
  async runAskStep(step) {
    const askId = `ask-${step.id ?? "x"}`;
    this.emit(KIND_ASK, {
      question: step.question ?? "",
      context: step.context ?? {},
    }, { askId });
    const answer = await this.waitAsk(askId, 3600);
    if (answer === null || answer === undefined) {
      const rep = { id: step.id, status: "failed", reason: "ask unanswered" };
      this.stepsReport.push(rep);
      this.emit(KIND_ERROR, { message: `ask ${askId} unanswered`, fatal: true });
      return rep;
    }
    const rep = { id: step.id, status: "ok", answer };
    this.stepsReport.push(rep);
    return rep;
  }

  /* --- claude agent backend (whole-goal delegation) --- */
  async runClaudeBackend() {
    let claudeBin = which("claude", this.env);
    if (!claudeBin) {
      // claude self-updates can break the PATH symlink (npm native-binary
      // distribution) — probe common install locations; the in-package
      // binary is preferred (self-update refreshes it in place)
      const cands = [
        "/usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
        "/usr/local/bin/claude",
        "/usr/bin/claude",
        join(homedir(), ".local/bin/claude"),
        join(homedir(), ".claude/local/claude"),
      ];
      if (process.platform === "win32") {
        // npm global prefix on Windows: %APPDATA%\npm\node_modules\...
        const appData = (this.env && this.env.APPDATA)
          || process.env.APPDATA
          || join(homedir(), "AppData", "Roaming");
        cands.push(
          join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
          join(homedir(), ".local", "bin", "claude.exe"),
        );
      }
      for (const cand of cands) {
        try {
          if (existsSync(cand)) { claudeBin = cand; break; }
        } catch { /* next */ }
      }
    }
    if (!claudeBin) {
      this.emit(KIND_ERROR, {
        message: "claude CLI not found on device; agent backend unavailable",
        fatal: true,
      });
      return this.finish(ST_FAILED, "claude CLI not found on device");
    }
    // Windows npm shim is <prefix>\npm\claude.cmd; Node refuses to spawn a
    // .cmd/.bat without a shell (EINVAL), so use the native claude.exe next
    // to it when present (the shim just execs that file).
    const nativeTarget = nativeClaudeTarget(claudeBin);
    if (nativeTarget) claudeBin = nativeTarget;
    const c = this.constraints;
    const maxTurns = Number(c.maxSteps ?? DEFAULTS.maxSteps);
    const timeoutMs = Number(c.timeoutMs ?? DEFAULTS.timeoutMs);
    const cmd = [
      "-p", this.goal.objective ?? "",
      "--output-format", "stream-json", "--verbose",
      "--max-turns", String(maxTurns),
    ];
    // autonomous tool use requires skipping interactive permission prompts
    // in headless mode (opt-in via constraints.claudeAutoApprove)
    if (c.claudeAutoApprove) cmd.push("--dangerously-skip-permissions");
    const forbidden = c.forbidden ?? [];
    if (forbidden.length) {
      cmd.push(
        "--append-system-prompt",
        "Forbidden operations (never perform): " + forbidden.join("; "),
      );
    }
    const cwd = this.goal.workspace || undefined;
    this.emit(KIND_PROGRESS, {
      backend: "claude", phase: "running",
      maxTurns, timeoutMs,
    });
    let proc;
    try {
      // Still a .cmd/.bat (no native exe beside it): run it through cmd.exe.
      // spawn of a batch file without a shell throws EINVAL on Windows.
      let spawnFile = claudeBin;
      let spawnArgs = cmd;
      let verbatim = false;
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(claudeBin)) {
        spawnFile = (this.env && this.env.ComSpec) || process.env.ComSpec || "cmd.exe";
        spawnArgs = ["/d", "/s", "/c",
          `"${[claudeBin, ...cmd].map(quoteWindowsArg).join(" ")}"`];
        verbatim = true;
      }
      proc = spawn(spawnFile, spawnArgs, treeSpawnOptions({
        cwd,
        env: this.env || undefined,
        stdio: ["ignore", "pipe", "pipe"], // DEVNULL stdin
        windowsHide: true,
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      }));
    } catch (err) {
      this.emit(KIND_ERROR, { message: `claude spawn failed: ${err}`, fatal: true });
      return this.finish(ST_FAILED, "claude spawn failed");
    }

    const toolUses = [];
    const outcome = await new Promise((resolve) => {
      let buf = "";
      let final = null;
      let killed = false;
      let settled = false;
      let exitGrace = null;
      let killGrace = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearInterval(iv);
        clearTimeout(watcher);
        clearTimeout(exitGrace);
        clearTimeout(killGrace);
        resolve({ final, killed });
      };
      // claude CLI 自己还会起工具子进程：终止要连整棵树，否则它们持有
      // 管道、close 永不到来
      let terminating = false;
      const terminate = () => {
        if (terminating) return; // the deadline poll and the watcher may both fire
        terminating = true;
        killTree(proc);
        killGrace = setTimeout(done, KILL_GRACE_MS); // 兜底：不挂死
      };
      const watcher = setTimeout(terminate, timeoutMs);
      const iv = setInterval(() => {
        if (!this.pollInjections() || this.cancelled) {
          killed = true;
          terminate();
        }
      }, 500);
      proc.stdout?.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl < 0) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.type === "assistant") {
            for (const blk of msg.message?.content ?? []) {
              if (blk.type === "tool_use") {
                toolUses.push(blk.name);
                this.emit(KIND_PROGRESS, {
                  backend: "claude", tool: blk.name, phase: "tool_use",
                });
              }
            }
          } else if (msg.type === "result") {
            final = msg;
          }
        }
      });
      proc.on("error", () => { final = final ?? null; });
      proc.on("exit", () => {
        // 进程已退出即结果已定；后代若仍持有管道，close 不会来
        exitGrace = setTimeout(done, EXIT_GRACE_MS);
      });
      proc.on("close", () => done());
    });

    if (outcome.killed || this.cancelled) {
      return this.finish(ST_CANCELLED, "claude backend cancelled");
    }
    const final = outcome.final;
    if (!final) {
      return this.finish(ST_FAILED, "claude ended without result (timeout or crash)");
    }
    const subtype = final.subtype ?? "";
    if (subtype !== "success") {
      return this.finish(ST_FAILED, `claude result: ${subtype}`);
    }
    const text = String(final.result ?? "").slice(0, 800);
    this.artifacts.push({ path: "<claude-result>", kind: "summary", stepId: "claude" });
    return this.finish(
      ST_SUCCESS,
      text || `claude completed with ${toolUses.length} tool uses`,
    );
  }

  /* --- recon --- */
  ensureWorkspaceSteps(ews) {
    const path = ews.path;
    const branch = ews.branch || "";
    const steps = [];
    if (existsSync(join(path, ".git"))) {
      steps.push({
        id: "ensure-ws-fetch", type: "shell",
        command: `git -C ${shq(path)} fetch origin --prune`,
        success: { exitCode: 0 }, retries: 1, retryBackoffMs: 1000,
      });
      if (branch) {
        steps.push({
          id: "ensure-ws-checkout", type: "shell",
          command: `git -C ${shq(path)} checkout ${shq(branch)}`,
          success: { exitCode: 0 },
        });
        steps.push({
          id: "ensure-ws-ff", type: "shell",
          command: `git -C ${shq(path)} merge --ff-only origin/${shq(branch)}`,
          success: { exitCode: 0 }, optional: true,
        });
      }
    } else {
      const cmd = `git clone ${branch ? `--branch ${shq(branch)} ` : ""}${shq(ews.repoUrl)} ${shq(path)}`;
      steps.push({
        id: "ensure-ws-clone", type: "shell",
        command: cmd.trim(), success: { exitCode: 0 },
        retries: 1, retryBackoffMs: 2000,
      });
    }
    return { steps, branch };
  }

  async ensureWorkspace(ews) {
    const { steps, branch } = this.ensureWorkspaceSteps(ews);
    let last = { status: "ok" };
    for (const s of steps) {
      const rep = await this.runStep(s);
      last = rep;
      if (rep.status === "failed") return rep;
      if (rep.status === "skipped" && s.id === "ensure-ws-ff") {
        this.assumptions.push(
          `workspace ${ews.path} diverged from origin/${branch}; left as-is`);
      }
    }
    if (branch) {
      this.assumptions.push(`workspace pinned to branch ${branch}`);
    }
    return last;
  }

  async tryRemotePlanner(facts) {
    // planner slot: goal.planner='remote-llm' — run the planner command
    // configured in <state-dir>/planner.json {"command": ...} (templates
    // {objective} and {recon_file}); must print a plan JSON on stdout.
    // Any failure falls back to the recon+ask flow (recorded as assumption).
    let cmdTmpl = null;
    try {
      const pjson = JSON.parse(readFileSync(join(this.stateDir, "planner.json"), "utf8"));
      cmdTmpl = pjson.command ?? null;
    } catch { /* no planner configured */ }
    if (!cmdTmpl) {
      this.assumptions.push(
        "planner=remote-llm but no planner command configured " +
        "(planner.json missing in state dir); fell back to ask flow");
      return null;
    }
    let reconPath = "";
    try {
      reconPath = join(tmpdir(), `rda-recon-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(reconPath, JSON.stringify({
        objective: this.goal.objective,
        recon: facts,
      }));
      const cmd = cmdTmpl
        .replaceAll("{objective}", String(this.goal.objective))
        .replaceAll("{recon_file}", reconPath);
      const res = await runShell(cmd, { timeoutMs: 180000 });
      const out = (res.stdout || "").trim();
      if (res.returncode !== 0) {
        this.assumptions.push(`remote planner rc=${res.returncode}; fell back to ask flow`);
        return null;
      }
      const start = out.indexOf("{");
      const end = out.lastIndexOf("}");
      if (start < 0 || end <= start) {
        throw new Error("planner stdout has no JSON object");
      }
      const plan = JSON.parse(out.slice(start, end + 1));
      const synthetic = {
        protocol: PROTOCOL_VERSION, goalId: this.goalId, deviceId: "x",
        objective: "validate planned program", plan,
      };
      const [ok, err] = validateGoal(synthetic);
      if (!ok) throw new Error(`planner plan invalid: ${err}`);
      this.assumptions.push("plan produced by remote planner");
      return plan;
    } catch (err) {
      this.assumptions.push(`remote planner failed (${err}); fell back to ask flow`);
      return null;
    } finally {
      try {
        if (reconPath && existsSync(reconPath)) rmSync(reconPath, { force: true });
      } catch { /* best effort */ }
    }
  }

  async runRecon() {
    const osMod = await import("node:os");
    const facts = {};
    try {
      facts.os = `${osMod.type()} ${osMod.release()}`;
      facts.arch = osMod.arch();
      facts.node = process.version;
      facts.hostname = osMod.hostname();
      facts.cpus = osMod.cpus().length;
      try {
        if (existsSync("/proc/meminfo")) {
          for (const line of readFileSync("/proc/meminfo", "utf8").split("\n")) {
            if (line.startsWith("MemAvailable")) {
              facts.memAvailableKB = Number(line.split(/\s+/)[1]);
              break;
            }
          }
        }
      } catch { /* ignore */ }
      const tools = {};
      for (const t of ["git", "make", "gcc", "python3", "node", "docker", "adb"]) {
        tools[t] = Boolean(which(t, this.env));
      }
      facts.tools = tools;
      // agent/ZCode-Server detection (capability reporting)
      const agents = {};
      agents.claude = Boolean(which("claude", this.env));
      agents.codex = Boolean(which("codex", this.env));
      const zs = {
        installed: existsSync(join(homedir(), ".zcode", "server")),
        version: null, running: false, pid: null,
      };
      if (zs.installed) {
        try {
          const st = JSON.parse(readFileSync(
            join(homedir(), ".zcode", "server", "run", "status.json"), "utf8"));
          zs.version = st.version ?? null;
          zs.pid = st.pid ?? null;
          zs.running = st.state === "ready" && Boolean(st.pid) &&
            existsSync(`/proc/${st.pid}`);
        } catch { /* ignore */ }
      }
      agents.zcode_server = zs;
      facts.agents = agents;
      const ws = this.goal.workspace;
      if (ws && existsSync(ws) && statSync(ws).isDirectory()) {
        const entries = readdirSync(ws).sort().slice(0, 30);
        const gitState = {};
        try {
          const r = await runShell("git status --porcelain -b | head -5", { cwd: ws, timeoutMs: 10000 });
          gitState.statusTail = (r.stdout || "").trim();
          const r2 = await runShell("git log --oneline -1", { cwd: ws, timeoutMs: 10000 });
          gitState.head = (r2.stdout || "").trim();
        } catch { /* ignore */ }
        facts.workspace = { path: ws, entries, git: gitState };
      }
    } catch (err) {
      facts.error = String(err);
    }
    return facts;
  }

  /* --- main loop --- */
  async run() {
    try {
      const ws = this.goal.workspace;
      if (ws && existsSync(ws)) {
        this.cwd = ws;
      }
      const osMod = await import("node:os");
      this.emit(KIND_STARTED, {
        rdaVersion: RDA_VERSION,
        node: process.version,
        host: osMod.hostname(),
        pid: process.pid,
      });

      if (this.goal.ensureWorkspace) {
        const rep = await this.ensureWorkspace(this.goal.ensureWorkspace);
        if (rep.status === "failed") {
          return this.finish(ST_FAILED, `ensureWorkspace failed: ${rep.reason}`);
        }
      }

      if ((this.goal.agent ?? "builtin") === "claude") {
        return await this.runClaudeBackend();
      }

      let plan = this.goal.plan ?? null;
      let reconFacts = null;
      if (!plan || !(plan.steps ?? []).length) {
        reconFacts = await this.runRecon();
        this.emit(KIND_RECON, { facts: reconFacts });
        if (this.goal.planner === "remote-llm") {
          plan = await this.tryRemotePlanner(reconFacts) ?? null;
        }
      }
      if (!plan || !(plan.steps ?? []).length) {
        const askId = "plan-req-1";
        this.emit(KIND_ASK, {
          question: "goal has no plan; send steer with plan steps after reviewing recon",
          context: { recon: reconFacts ?? {} },
        }, { askId });
        const answer = await this.waitAsk(askId, 3600);
        if (answer === null || answer === undefined) {
          return this.finish(
            this.timedOut ? ST_TIMEOUT : ST_FAILED,
            "no plan received for plan-less goal");
        }
        const newPlan = (answer ?? {}).plan;
        const synthetic = {
          protocol: PROTOCOL_VERSION, goalId: this.goalId, deviceId: "x",
          objective: "validate steered plan", plan: newPlan,
        };
        const [ok, err] = validateGoal(synthetic);
        if (!ok) {
          return this.finish(ST_FAILED, `steered plan invalid: ${err}`);
        }
        plan = newPlan;
        this.assumptions.push("plan received via steer at runtime");
      }

      const steps = [...(plan.steps ?? [])];
      let queueSteps = steps.concat(this.extraRuns); // steer run: directives append
      let failedRequired = false;
      let executed = 0;
      while (executed < queueSteps.length) {
        if (!this.pollInjections()) break;
        if (this.timedOut || this.deadlinePassed()) {
          this.timedOut = true;
          break;
        }
        if (!this.budgetLeft()) {
          this.emit(KIND_ERROR, {
            message: `RAO_BUDGET_EXCEEDED: maxSteps=${this.maxSteps}`,
            fatal: true,
          });
          return this.finish(ST_TIMEOUT, "step budget exhausted");
        }
        const step = queueSteps[executed];
        executed++;
        const rep = step.type === "ask"
          ? await this.runAskStep(step)
          : await this.runStep(step);
        if (rep.status === "failed") {
          failedRequired = true;
          break;
        }
        // new steer run: directives may have appeared
        if (queueSteps.length !== steps.length + this.extraRuns.length) {
          queueSteps = steps.concat(this.extraRuns);
        }
      }

      if (this.cancelled) return this.finish(ST_CANCELLED, "cancelled via steer");
      if (this.timedOut) return this.finish(ST_TIMEOUT, "goal deadline exceeded");
      if (failedRequired) return this.finish(ST_FAILED, "required step failed");
      const doneOk = this.stepsReport.filter((r) => r.status === "ok");
      const skipped = this.stepsReport.filter((r) => r.status === "skipped");
      if (skipped.length && doneOk.length) {
        return this.finish(ST_PARTIAL, "completed with skipped optional steps");
      }
      return this.finish(ST_SUCCESS, "all steps ok");
    } catch (err) {
      // engine bug / unexpected
      log(`engine error: ${err?.stack || err}`);
      try {
        this.emit(KIND_ERROR, { message: `rda engine error: ${err}`, fatal: true });
      } catch { /* sink broken */ }
      return this.finish(ST_FAILED, `engine error: ${err}`);
    }
  }

  finish(status, summary) {
    const data = {
      status, summary,
      steps: this.stepsReport,
      artifacts: this.artifacts,
      assumptions: this.assumptions,
      steerNotes: this.steerNotes,
      metrics: {
        stepAttempts: this.stepAttempts,
        retries: this.totalRetries,
        durationMs: Math.max(0, nowMs() - this.startedMs),
      },
    };
    this.emit(KIND_RESULT, data);
    this.finalStatus = status;
    return status === ST_TIMEOUT ? EXIT_TIMEOUT
      : status === ST_CANCELLED ? EXIT_CANCELLED
        : EXIT_OK;
  }
}

/** Platform-aware shell quoting (POSIX: single quotes; Windows: double quotes) */
export function shq(s) {
  if (process.platform === "win32") return `"${s}"`;
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}

/* ------------------------------------------------------------------ *
 * CLI entry
 * ------------------------------------------------------------------ */
function readFirstLine(stream) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stream, terminal: false });
    rl.once("line", (l) => resolve({ rl, line: l }));
  });
}

export async function main(argv = process.argv.slice(2)) {
  const a = [...argv];
  let stateDir = null;
  const i = a.indexOf("--state-dir");
  if (i >= 0) {
    stateDir = a[i + 1] ?? null;
    a.splice(i, 2);
  }
  if (a.length < 1 || a[0] !== "run-goal") {
    process.stderr.write("usage: node rda.mjs run-goal [--state-dir DIR]\n");
    return 2;
  }
  const { rl, line } = await readFirstLine(process.stdin);
  rl.on("error", () => { /* stdin error: goal loop ends via exit codes */ });
  const raw = (line || "").trim();
  if (!raw) {
    process.stderr.write("no goal received on stdin\n");
    rl.close();
    return 2;
  }
  let goal;
  try {
    goal = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`goal json invalid: ${err}\n`);
    rl.close();
    return 2;
  }
  const [ok, err] = validateGoal(goal);
  if (!ok) {
    const gid = typeof goal === "object" && goal !== null
      ? goal.goalId ?? "?" : "?";
    process.stderr.write(`goal invalid: ${err}\n`);
    process.stdout.write(JSON.stringify(makeEvent(
      KIND_ERROR, gid, { message: `RAO_GOAL_INVALID: ${err}`, fatal: true })) + "\n");
    rl.close();
    return 2;
  }
  const engine = new GoalEngine(goal, { stateDir });
  // post-goal stdin lines are injections (steer/cancel/ping)
  rl.on("line", (l) => {
    const t = (l || "").trim();
    if (!t) return;
    try {
      engine.inject(JSON.parse(t));
    } catch {
      log(`non-json injection dropped: ${t.slice(0, 120)}`);
    }
  });
  const code = await engine.run();
  rl.close();
  return code;
}

/** 入口守卫：比较 REAL 路径（npm bin/符号链接下 argv[1] 是链接路径） */
function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then((code) => { process.exitCode = code; });
}
