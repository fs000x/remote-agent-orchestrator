/**
 * CLI 验证闸门（v2 P1，DESIGN-V2 §13.6、§15.4）
 *
 * 用真实的 `rao` 进程在临时状态目录里走一遍 CLI 的生命周期：
 *   status（未运行）→ start → start（已在运行）→ status → env refresh →
 *   token rotate / token rotate --mcp → run（经 core 派发，未知设备被拒）→
 *   restart（换新进程）→ stop → mcp 自动拉起 core →
 *   版本握手（假 core 报更高版本：读告警、写拒绝并提示 rao restart）→
 *   autoStart=false 时不拉起。
 *
 * 用法：node scripts/cli-verify.mjs
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => {
  console.log(`[cli-verify] ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

const state = mkdtempSync(join(tmpdir(), "rao-cli-verify-"));
mkdirSync(join(state, "core"), { recursive: true });
const cfgPath = join(state, "core", "config.json");
const baseCfg = {
  node: { roles: ["initiate"] },
  server: { url: null },
  executor: { maxConcurrentGoals: 2 },
  core: { localPort: 0, mcpPort: 0, autoStart: true, managedBy: "none", drainTimeoutSec: 2 },
  legacy: { devicesJson: join(state, "devices.json") },
};
writeFileSync(cfgPath, JSON.stringify(baseCfg));
const env = { ...process.env, RAO_STATE_DIR: state };

/** run the CLI once, collect output and exit code */
function cliRun(args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", (c) => { out += c; });
    if (opts.stdin !== undefined) p.stdin.write(opts.stdin);
    if (opts.keepOpen) {
      resolve({ proc: p, out: () => out });
      return;
    }
    p.stdin.end();
    p.on("close", (code) => resolve({ code, out }));
  });
}

const creds = () => JSON.parse(readFileSync(join(state, "core", "credentials.json"), "utf8"));
const runtime = () => {
  try { return JSON.parse(readFileSync(join(state, "core", "runtime.json"), "utf8")); } catch { return null; }
};
const health = async () => {
  const rt = runtime();
  if (!rt) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${rt.ports.local}/api/health`);
    return await r.json();
  } catch { return null; }
};

try {
  // 1. status without a core
  let r = await cliRun(["status"]);
  check(r.code === 1 && /not running/.test(r.out), "status with no core -> exit 1, not running");

  // 2. start
  r = await cliRun(["start"]);
  check(r.code === 0 && /rao core \S+ started/.test(r.out) && /local API\s+http:\/\/127\.0\.0\.1:\d+/.test(r.out),
    `rao start -> starts a core:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);
  const rt1 = runtime();
  check(rt1 && typeof rt1.pid === "number", "runtime.json names the new core");

  // 3. start again -> already running
  r = await cliRun(["start"]);
  check(r.code === 0 && /already running/.test(r.out), "rao start again -> already running, exit 0");

  // 4. status
  r = await cliRun(["status"]);
  check(r.code === 0 && /rao core \S+ running/.test(r.out) && /node\s+\S+ roles=\[/.test(r.out) && /MCP\s+http:\/\/127\.0\.0\.1:\d+\/mcp/.test(r.out),
    `status -> running, node, roles, MCP url:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  // 5. env refresh
  r = await cliRun(["env", "refresh"]);
  const envSnap = JSON.parse(readFileSync(join(state, "core", "env.json"), "utf8"));
  check(r.code === 0 && envSnap.v === 1 && envSnap.PATH === process.env.PATH, "rao env refresh -> core/env.json has this shell's PATH");

  // 6. token rotate (api, then mcp)
  const before = creds();
  const port = rt1.ports.local;
  r = await cliRun(["token", "rotate"]);
  const after = creds();
  const oldApi = await fetch(`http://127.0.0.1:${port}/api/node`, { headers: { authorization: `Bearer ${before.apiToken}` } });
  const newApi = await fetch(`http://127.0.0.1:${port}/api/node`, { headers: { authorization: `Bearer ${after.apiToken}` } });
  check(r.code === 0 && after.apiToken !== before.apiToken && oldApi.status === 401 && newApi.status === 200,
    `rao token rotate -> old API token 401, new token 200 (${oldApi.status}/${newApi.status})`);
  const beforeMcp = creds();
  r = await cliRun(["token", "rotate", "--mcp"]);
  const afterMcp = creds();
  const mport = rt1.ports.mcp;
  const initBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "cli-verify", version: "1" } } });
  const oldMcp = await fetch(`http://127.0.0.1:${mport}/mcp`, { method: "POST", headers: { authorization: `Bearer ${beforeMcp.mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: initBody });
  const newMcp = await fetch(`http://127.0.0.1:${mport}/mcp`, { method: "POST", headers: { authorization: `Bearer ${afterMcp.mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: initBody });
  check(r.code === 0 && afterMcp.mcpToken !== beforeMcp.mcpToken && oldMcp.status === 401 && newMcp.status === 200,
    `rao token rotate --mcp -> old MCP token 401, new token 200 (${oldMcp.status}/${newMcp.status})`);
  // the api token was not touched by the mcp rotation
  check(afterMcp.apiToken === after.apiToken, "rotating the MCP token leaves the local API token alone");

  // 7. run through the core: an unknown device is refused by the core
  r = await cliRun(["run", "--device", "ghost", "echo hi"]);
  check(r.code === 1 && /DEVICE_NOT_FOUND/.test(r.out), `rao run --device ghost -> DEVICE_NOT_FOUND through the core:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  // 8. restart: a new process, same version, new instance id
  const h1 = await health();
  r = await cliRun(["restart"]);
  const rt2 = runtime();
  const h2 = await health();
  check(r.code === 0 && rt2 && rt2.pid !== rt1.pid && h1?.data?.instanceId !== h2?.data?.instanceId,
    `rao restart -> new pid ${rt1.pid} -> ${rt2?.pid}, new instance`);
  check(r.code === 0 && /rao core \S+ started/.test(r.out), "rao restart prints the new core");

  // 9. stop
  r = await cliRun(["stop"]);
  check(r.code === 0 && /rao core stopped/.test(r.out) && !existsSync(join(state, "core", "runtime.json")),
    "rao stop -> drained, runtime.json removed");
  r = await cliRun(["status"]);
  check(r.code === 1, "status after stop -> exit 1");

  // 10. rao mcp auto-starts a core when none is running (§13.6)
  const mcpProc = await cliRun(["mcp"], { keepOpen: true });
  mcpProc.proc.stdin.write(`${initBody}\n`);
  let mOut = "";
  mcpProc.proc.stdout.on("data", (c) => { mOut += c; });
  for (let i = 0; i < 150 && !mOut.includes("\n"); i++) await sleep(100);
  const autoStarted = runtime();
  check(mOut.includes("remote-agent-orchestrator") && Boolean(autoStarted),
    "rao mcp with no core -> auto-starts one and forwards initialize");
  mcpProc.proc.stdin.end();
  const mcpCode = await new Promise((res) => mcpProc.proc.on("close", res));
  check(mcpCode === 0, `rao mcp exits 0 when its stdin closes (${mcpCode})`);
  r = await cliRun(["stop"]);
  check(r.code === 0, "auto-started core stopped cleanly");

  // 11. version handshake against a fake, newer core: reads warn, writes refuse
  let wroteGoals = false;
  const fake = createServer((req, res) => {
    if (req.url === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: {
        service: "rao-core", instanceId: "fake-instance", version: "9.9.9", pid: 424242,
        draining: false, roles: ["initiate"], nodeId: "fake", ports: { local: 0, mcp: 0 },
      } }));
      return;
    }
    if (req.url === "/api/goals" && req.method === "POST") wroteGoals = true;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, data: { nodeId: "fake", roles: ["initiate"], server: { url: null }, goals: [] } }));
  });
  await new Promise((res) => fake.listen(0, "127.0.0.1", res));
  const fakePort = fake.address().port;
  writeFileSync(join(state, "core", "runtime.json"), JSON.stringify({
    pid: 424242, instanceId: "fake-instance", startedAt: 0, version: "9.9.9", ports: { local: fakePort, mcp: 0 },
  }));
  r = await cliRun(["status"]);
  check(r.code === 0 && /warning:.*different major version.*rao restart/.test(r.out) && /rao core 9\.9\.9 running/.test(r.out),
    `version skew: status (read) warns and still answers:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);
  r = await cliRun(["run", "--device", "ghost", "echo hi"]);
  check(r.code === 1 && /different major version.*rao restart/.test(r.out) && !wroteGoals,
    `version skew: rao run (write) is refused with rao restart and never reaches the core:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);
  await new Promise((res) => fake.close(res));
  rmSync(join(state, "core", "runtime.json"), { force: true });

  // 12. autoStart: false -> no auto-start, says how to start one
  writeFileSync(cfgPath, JSON.stringify({ ...baseCfg, core: { ...baseCfg.core, autoStart: false } }));
  r = await cliRun(["mcp"], { stdin: `${initBody}\n` });
  check(r.code === 1 && /autoStart is false.*rao start/.test(r.out), `autoStart=false -> rao mcp refuses to auto-start: ${r.out.trim()}`);
  const mPorts = [9730, 9731];
  void mPorts;
} catch (err) {
  check(false, `unexpected: ${String(err?.stack ?? err)}`);
} finally {
  // never leave a core (or the fake runtime) behind
  try {
    const rt = runtime();
    if (rt?.pid && rt.instanceId !== "fake-instance") { try { process.kill(rt.pid); } catch { /* gone */ } }
  } catch { /* nothing */ }
  try {
    const r = await cliRun(["stop"]);
    void r;
  } catch { /* nothing */ }
  rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `[cli-verify] FAILED (${failed})` : "[cli-verify] PASS");
process.exit(failed ? 1 : 0);
