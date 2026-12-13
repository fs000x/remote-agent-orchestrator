/**
 * 重启恢复验证闸门（v2 P1，DESIGN-V2 §15.1）
 *
 * P1 的验收项之一：「core 重启后进行中的 goal 恢复」。本脚本用真实的 SSH
 * daemon 传输跑两个进程：
 *   进程 A（dispatch）：派发一个会跑一会儿的 goal，等状态目录里的记录变成
 *       running、执行端已回事件，然后直接 process.exit —— 不收尾、不落
 *       终态，等于被硬杀（kill -9 / End Task）。
 *   进程 B（recover）：从同一个状态目录启动，recover() 重新 attach，等 goal
 *       结束，核对结果。
 *
 * 用法：
 *   node scripts/recovery-verify.mjs --device <device-id> [--sleep-sec 8]
 * 依赖：config/devices.json 中该设备配置（SSH 密码认证）；设备已装 Node ≥ 18。
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DeviceRegistry } from "../dist/devices.js";
import { Orchestrator } from "../dist/orchestrator.js";
import { SshDaemonTransport } from "../dist/transports/sshDaemon.js";

const argv = process.argv.slice(2);
function flag(name, dflt) {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}
const deviceId = flag("--device");
const sleepSec = Number(flag("--sleep-sec", 8));
const phase = flag("--phase");
const self = fileURLToPath(import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => {
  console.error(`[recovery-verify] FAIL: ${msg}`);
  process.exit(1);
};

if (!deviceId || deviceId === true) {
  fail("usage: --device <device-id> [--sleep-sec 8]");
}

/* ---------------- child phases ---------------- */
function store() {
  return {
    goals: join(process.env.RAO_RECOVERY_DIR, "goals"),
    reports: join(process.env.RAO_RECOVERY_DIR, "reports"),
    dags: join(process.env.RAO_RECOVERY_DIR, "dags"),
  };
}

async function boot() {
  const registry = new DeviceRegistry();
  await registry.reload();
  const transport = new SshDaemonTransport(registry.settings.rdaDir ?? "$HOME/.rao/runtime");
  return new Orchestrator({ registry, transport, store: store() });
}

function recordOf(goalId) {
  try {
    return JSON.parse(readFileSync(join(store().goals, `${goalId}.json`), "utf8"));
  } catch {
    return null;
  }
}

if (phase === "dispatch") {
  const orch = await boot();
  const [d] = orch.dispatch([deviceId], {
    protocol: "rao/1",
    objective: "recovery gate: keep running across a core restart",
    agent: "builtin",
    plan: {
      planner: "main-agent",
      steps: [{
        id: "s1",
        type: "shell",
        command: `sleep ${sleepSec}; echo recovered-ok`,
        success: { stdoutContains: "recovered-ok" },
      }],
    },
    constraints: { timeoutMs: 120_000 },
  });
  // the goal is really under way on the executor: state running on disk and
  // the first events have come back over the bridge
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    const run = orch.getRun(d.goalId);
    const rec = recordOf(d.goalId);
    ready = run.state === "running" && (run.chan?.events.length ?? 0) >= 1 &&
      rec?.state === "running";
    if (run.isTerminal()) fail(`goal ended before the "crash": ${run.state} ${run.error ?? ""}`);
    await sleep(200);
  }
  if (!ready) fail("goal never reached running on the executor");
  console.log(`[recovery-verify] dispatched ${d.goalId}; record=running; exiting without finalize`);
  process.exit(0); // the hard kill: no drain, no finalize
}

if (phase === "recover") {
  const goalId = process.env.RAO_RECOVERY_GOAL;
  const orch = await boot();
  const t0 = Date.now();
  const out = await orch.recover();
  console.log(`[recovery-verify] recover(): ${JSON.stringify(out)} in ${Date.now() - t0}ms`);
  if (!out.resumed.includes(goalId)) fail(`goal ${goalId} was not resumed`);
  const run = orch.getRun(goalId);
  const done = await run.waitTerminal((sleepSec + 60) * 1000);
  if (!done) fail("goal did not reach a terminal state in time");
  const rec = recordOf(goalId);
  console.log(`[recovery-verify] state=${run.state} result=${JSON.stringify(run.result?.summary)}`);
  console.log(`[recovery-verify] events=${(rec?.events ?? []).map((e) => e.kind).join(",")}`);
  console.log(`[recovery-verify] record.state=${rec?.state} finishedMs=${rec?.finishedMs}`);
  if (run.state !== "done" || run.result?.status !== "success") {
    fail(`expected done/success, got ${run.state}/${run.result?.status}: ${run.error ?? ""}`);
  }
  if (rec?.state !== "done" || !rec.finishedMs) fail("terminal record was not written");
  console.log("[recovery-verify] PASS");
  process.exit(0);
}

/* ---------------- parent ---------------- */
const dir = mkdtempSync(join(tmpdir(), "rao-recovery-verify-"));
const env = { ...process.env, RAO_RECOVERY_DIR: dir };

function runPhase(name, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [self, "--device", deviceId, "--phase", name,
      "--sleep-sec", String(sleepSec)], {
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    child.on("close", (code) => resolve({ code, out }));
  });
}

try {
  const a = await runPhase("dispatch");
  process.stdout.write(a.out);
  if (a.code !== 0) fail(`dispatch phase exited ${a.code}`);
  const goalId = /\[recovery-verify\] dispatched ([0-9a-f-]+)/.exec(a.out)?.[1];
  if (!goalId) fail("could not read the goalId of the dispatch phase");
  // the goal is still running on the device; give it a moment so the new core
  // attaches mid-flight rather than at the very start
  await sleep(1000);
  const b = await runPhase("recover", { RAO_RECOVERY_GOAL: goalId });
  process.stdout.write(b.out);
  if (b.code !== 0) fail(`recover phase exited ${b.code}`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
