/**
 * `rao run` 经 core 到真机的验证闸门（v2 P1，DESIGN-V2 §15.1 验收项）
 *
 * 用真实的 CLI 进程与真实的 core 进程，把一条命令派发到 config/devices.json
 * 里的一台设备（SSH daemon 传输）并等它完成：
 *   rao start（独立状态目录，legacy.devicesJson 指向现有 devices.json）
 *   → rao run --device <id> 'echo core-run-ok'
 *   → 记录落在 state/goals/<goalId>.json（状态 done）
 *   → rao status → rao stop
 *
 * 用法：
 *   node scripts/run-verify.mjs --device diablo-100 [--devices config/devices.json]
 * 依赖：devices.json 里有该设备（SSH 密码认证）；设备已装 Node ≥ 18，daemon 能起来。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};
const deviceId = flag("--device", "diablo-100");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const devicesPath = resolve(repoRoot, flag("--devices", "config/devices.json"));
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let failed = 0;
const check = (ok, what) => {
  console.log(`[run-verify] ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
if (!existsSync(devicesPath)) {
  console.error(`[run-verify] FAIL: ${devicesPath} not found (it is gitignored and holds the device credentials)`);
  process.exit(1);
}

const state = mkdtempSync(join(tmpdir(), "rao-run-verify-"));
mkdirSync(join(state, "core"), { recursive: true });
writeFileSync(join(state, "core", "config.json"), JSON.stringify({
  node: { roles: ["initiate"] },
  server: { url: null },
  executor: { maxConcurrentGoals: 2 },
  core: { localPort: 0, mcpPort: 0, autoStart: true, drainTimeoutSec: 10 },
  legacy: { devicesJson: devicesPath },
}));
const env = { ...process.env, RAO_STATE_DIR: state };

function cliRun(args, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", (c) => { out += c; });
    const timer = setTimeout(() => { p.kill(); resolve({ code: -1, out: `${out}\n[timeout]` }); }, timeoutMs);
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

try {
  let r = await cliRun(["start"], 30_000);
  check(r.code === 0 && /started/.test(r.out), `rao start:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  // list devices through the core: the legacy file is read, no credential leaks
  const rt = JSON.parse(readFileSync(join(state, "core", "runtime.json"), "utf8"));
  const creds = JSON.parse(readFileSync(join(state, "core", "credentials.json"), "utf8"));
  const devRes = await fetch(`http://127.0.0.1:${rt.ports.local}/api/devices`, {
    headers: { authorization: `Bearer ${creds.apiToken}` },
  });
  const devBody = await devRes.json();
  const devs = devBody.data?.devices ?? [];
  check(devs.some((d) => d.id === deviceId), `core sees device ${deviceId} from legacy.devicesJson (${devs.map((d) => d.id).join(",")})`);
  check(devRes.ok && !JSON.stringify(devBody).includes('"auth"'), "device list carries no auth object");

  r = await cliRun(["run", "--device", deviceId, "--timeout-ms", "60000", "echo core-run-ok"], 120_000);
  check(r.code === 0 && /\[rao\] status: success/.test(r.out) && /core-run-ok/.test(r.out),
    `rao run through the core -> success and the output:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  const goalDir = join(state, "state", "goals");
  const files = readdirSync(goalDir).filter((f) => f.endsWith(".json"));
  const rec = files.length ? JSON.parse(readFileSync(join(goalDir, files[0]), "utf8")) : null;
  check(rec && rec.state === "done" && rec.result?.status === "success" && rec.origin?.client === "rao-run",
    `goal record on disk: state=${rec?.state} status=${rec?.result?.status} origin=${JSON.stringify(rec?.origin)}`);
  check(rec && !JSON.stringify(rec).includes("\"status\":\"running\"") && rec.finishedMs > 0, "record finalized with finishedMs");

  r = await cliRun(["status"], 20_000);
  check(r.code === 0 && /goals\s+0 active, 1 in memory/.test(r.out),
    `rao status after the goal:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  r = await cliRun(["stop"], 30_000);
  check(r.code === 0 && /stopped/.test(r.out), "rao stop");
  check(!existsSync(join(state, "core", "runtime.json")), "runtime.json removed after stop");
} catch (err) {
  check(false, `unexpected: ${String(err?.stack ?? err)}`);
} finally {
  try {
    if (existsSync(join(state, "core", "runtime.json"))) await cliRun(["stop"], 20_000);
  } catch { /* nothing */ }
  rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `[run-verify] FAILED (${failed})` : "[run-verify] PASS");
process.exit(failed ? 1 : 0);
