/**
 * 集群验证闸门（v2 P2，DESIGN-V2 §19 P2 / §20 验收清单）
 *
 * 用真实进程走完「从零接入 → 派发 → 执行 → 恢复 → 撤销」：
 *   rao server init --non-interactive（server 密钥 + 本机管理令牌 + admin bundle）
 *   → rao server（前台）→ rao server bundle 签发 initiate/admin 与 execute 两张 bundle
 *   → 两个独立状态目录各自 rao join → 前台 rao core（节点 A=initiate，节点 B=execute）
 *   → 节点 A 上 rao run --device exec-b 'echo cluster-verify-ok' 由节点 B 的 core 内 executor 执行
 *   → 在节点 A 上经本地 API 派发一个 4 秒 goal，硬杀节点 A 的 core 后重启：重连恢复并拿到结果
 *   → rao server revoke exec-b：节点 B 的链路立即被撤销
 *
 * 用法：node scripts/cluster-verify.mjs（需先 npm run build）
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => {
  console.log(`[cluster-verify] ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const root = mkdtempSync(join(tmpdir(), "rao-cluster-verify-"));
const serverDir = join(root, "server-data");
const nodeA = join(root, "node-a");
const nodeB = join(root, "node-b");
const workB = join(root, "ws-b");
mkdirSync(serverDir, { recursive: true });
mkdirSync(nodeA, { recursive: true });
mkdirSync(nodeB, { recursive: true });
mkdirSync(workB, { recursive: true });
const port = await freePort();
writeFileSync(join(serverDir, "server.json"), JSON.stringify({
  link: { bind: `127.0.0.1:${port}`, publicAddress: `127.0.0.1:${port}` },
  status: { enable: false, bind: "127.0.0.1:9701" },
  bundle: { ttlSec: 86400 },
}));

const procs = [];
function runCli(args, envExtra = {}, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], {
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    p.stdout.on("data", (c) => { out += c; });
    p.stderr.on("data", (c) => { err += c; });
    const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve({ code: -1, out, err }); }, timeoutMs);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
function startCore(nodeRoot) {
  const p = spawn(process.execPath, [cli, "core", "--quiet"], {
    env: { ...process.env, RAO_STATE_DIR: nodeRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.out = "";
  p.stdout.on("data", (c) => { p.out += c; });
  p.stderr.on("data", (c) => { p.out += c; });
  p.done = new Promise((r) => p.on("close", (code) => r(code)));
  procs.push(p);
  return p;
}
function coreInfo(nodeRoot) {
  try {
    const rt = JSON.parse(readFileSync(join(nodeRoot, "core", "runtime.json"), "utf8"));
    const creds = JSON.parse(readFileSync(join(nodeRoot, "core", "credentials.json"), "utf8"));
    return { rt, creds, base: `http://127.0.0.1:${rt.ports.local}` };
  } catch { return null; }
}
async function coreApi(nodeRoot, path, init = {}) {
  const info = coreInfo(nodeRoot);
  if (!info) return { status: 0, json: null };
  try {
    const res = await fetch(`${info.base}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${info.creds.apiToken}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  } catch {
    return { status: 0, json: null };
  }
}
async function waitFor(pred, ms, what) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await pred()) return true;
    await sleep(100);
  }
  check(false, `${what} (timed out)`);
  return false;
}
function tuneConfig(nodeRoot, patch) {
  const path = join(nodeRoot, "core", "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  const merged = {
    ...cfg,
    core: { ...cfg.core, localPort: 0, mcpPort: 0, ...(patch.core ?? {}) },
    ...(patch.executor ? { executor: { ...cfg.executor, ...patch.executor } } : {}),
  };
  writeFileSync(path, JSON.stringify(merged, null, 2));
}

let serverProc = null;
let coreA = null;
let coreB = null;
try {
  /* 1. init */
  const init = await runCli(["server", "init", "--data-dir", serverDir,
    "--admin-node", "admin-boot", "--public-host", `127.0.0.1:${port}`, "--non-interactive"]);
  let initJson = null;
  try { initJson = JSON.parse(init.out); } catch { /* checked below */ }
  check(init.code === 0 && initJson?.createdAdminBundle === true && /^rao-join:\/\//.test(initJson?.adminBundle ?? ""),
    `rao server init --non-interactive -> fingerprint + first admin bundle (${initJson?.fingerprint})`);

  /* 2. foreground server */
  serverProc = spawn(process.execPath, [cli, "server", "--data-dir", serverDir], {
    env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.out = "";
  serverProc.stdout.on("data", (c) => { serverProc.out += c; });
  serverProc.stderr.on("data", (c) => { serverProc.out += c; });
  await waitFor(() => serverProc.out.includes("listening on"), 8000, "rao server listening");
  check(/listening on/.test(serverProc.out) && existsSync(join(serverDir, "server-key.json")),
    "rao server runs in the foreground and wrote server-key.json");

  /* 3. bundles through the on-machine CLI (local-admin loopback) */
  const bInit = await runCli(["server", "bundle", "--data-dir", serverDir, "--node", "init-a", "--roles", "initiate,admin"]);
  const initBundle = bInit.out.trim().split("\n")[0] ?? "";
  check(bInit.code === 0 && initBundle.startsWith("rao-join://"), "rao server bundle --node init-a --roles initiate,admin -> bundle text");
  const bExec = await runCli(["server", "bundle", "--data-dir", serverDir, "--node", "exec-b", "--roles", "execute"]);
  const execBundle = bExec.out.trim().split("\n")[0] ?? "";
  check(bExec.code === 0 && execBundle.startsWith("rao-join://"), "rao server bundle --node exec-b --roles execute -> bundle text");
  const bundleList = await runCli(["server", "nodes", "--data-dir", serverDir]);

  /* 4. join both nodes (separate state dirs) */
  let r = await runCli(["join", initBundle, "--yes"], { RAO_STATE_DIR: nodeA });
  check(r.code === 0 && /已写入/.test(r.out), "rao join on node A (initiate,admin)");
  r = await runCli(["join", execBundle, "--yes"], { RAO_STATE_DIR: nodeB });
  check(r.code === 0 && /已写入/.test(r.out), "rao join on node B (execute)");
  tuneConfig(nodeA, {});
  tuneConfig(nodeB, { executor: { workspace: { allow: [workB], default: workB } } });

  /* 5. start both cores */
  coreA = startCore(nodeA);
  coreB = startCore(nodeB);
  const liveA = await waitFor(async () => (await coreApi(nodeA, "/api/health")).json?.data?.link?.state === "live", 10_000, "node A link live");
  const liveB = await waitFor(async () => (await coreApi(nodeB, "/api/health")).json?.data?.link?.state === "live", 10_000, "node B link live");
  check(liveA && liveB, "both cores enrolled over rao-link/2 and are live");
  const credsB = JSON.parse(readFileSync(join(nodeB, "core", "credentials.json"), "utf8"));
  check(credsB.enrollToken === undefined, "node B discarded its one-time join token after enrollment");

  /* 6. directory reaches node A; rao run executes on node B's in-core executor */
  const seen = await waitFor(async () => {
    const d = await coreApi(nodeA, "/api/devices");
    return (d.json?.data?.devices ?? []).some((x) => x.id === "exec-b" && x.online === true);
  }, 8000, "exec-b appears in node A's directory");
  check(seen, "node directory: node A sees exec-b online over the link");
  r = await runCli(["run", "--device", "exec-b", "--timeout-ms", "30000", "echo cluster-verify-ok"], { RAO_STATE_DIR: nodeA }, 60_000);
  check(r.code === 0 && /\[rao\] status: success/.test(r.out) && /cluster-verify-ok/.test(r.out),
    `rao run through the core -> node B's executor -> result:\n${r.out.trim().split("\n").map((l) => "      " + l).join("\n")}`);

  /* 7. hard-kill node A mid-goal; the restarted core re-attaches and gets the result */
  const disp = await coreApi(nodeA, "/api/goals", {
    method: "POST",
    headers: { "x-rao-client": "cluster-verify" },
    body: {
      operationId: randomUUID(), deviceIds: ["exec-b"],
      goal: {
        protocol: "rao/1", objective: "survive an initiator restart", agent: "builtin",
        workspace: workB,
        plan: {
          planner: "main-agent",
          steps: [{
            id: "s1", type: "shell",
            // cross-platform 4 s pause (cmd.exe has no sleep)
            command: "node -e \"Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4000);console.log('recovered-ok')\"",
            success: { exitCode: 0 },
          }],
        },
        constraints: { timeoutMs: 20000 },
      },
    },
  });
  const goalId = disp.json?.data?.goalIds?.[0];
  check(disp.status === 200 && typeof goalId === "string", "dispatched a 4 s goal via node A's local API");
  await waitFor(async () => {
    const s = await coreApi(nodeA, `/api/goals/${goalId}`);
    const evs = s.json?.data?.events ?? [];
    return s.json?.data?.state === "running" && evs.length >= 1;
  }, 6000, "goal running on node B");
  const pidA = coreA.pid;
  try { coreA.kill("SIGKILL"); } catch { /* already gone */ }
  await coreA.done;
  await sleep(300);
  coreA = startCore(nodeA);
  const back = await waitFor(async () => (await coreApi(nodeA, "/api/health")).json?.ok === true, 10_000, "node A core restarted");
  check(back, `node A core killed (pid ${pidA}) and restarted`);
  const recovered = await waitFor(async () => {
    const s = await coreApi(nodeA, `/api/goals/${goalId}`);
    return ["done", "failed", "timeout", "cancelled"].includes(s.json?.data?.state) && s.json?.data?.result?.status === "success";
  }, 15_000, "goal recovered after the initiator restart");
  const fin = await coreApi(nodeA, `/api/goals/${goalId}`);
  const finEvents = fin.json?.data?.events ?? [];
  check(recovered && finEvents.some((e) => e.kind === "step_result" && JSON.stringify(e.data).includes("recovered-ok")),
    `goal ${goalId.slice(0, 8)}… done after restart recovery (${fin.json?.data?.result?.summary})`);
  const goalRec = JSON.parse(readFileSync(join(nodeA, "state", "goals", `${goalId}.json`), "utf8"));
  check(goalRec.state === "done" && goalRec.result?.status === "success", "terminal goal record on disk after recovery");

  /* 8. revoke node B */
  r = await runCli(["server", "revoke", "exec-b", "--data-dir", serverDir]);
  check(r.code === 0 && /revoked node exec-b/.test(r.out), "rao server revoke exec-b");
  const revokedB = await waitFor(async () => {
    const h = await coreApi(nodeB, "/api/health");
    return h.json?.data?.link?.revoked === true;
  }, 5000, "node B told it was revoked");
  check(revokedB, "node B's link was closed and reports revoked");
  const audit = await runCli(["server", "audit", "--data-dir", serverDir, "--n", "50"]);
  check(audit.code === 0 && /node_revoked/.test(audit.out) && /node_enrolled/.test(audit.out),
    "audit log has node_enrolled and node_revoked");
  void bundleList;
  void initBundle;
} catch (err) {
  check(false, `unexpected: ${String(err?.stack ?? err)}`);
} finally {
  for (const p of procs) { try { p.kill(); } catch { /* gone */ } }
  if (serverProc) { try { serverProc.kill(); } catch { /* gone */ } }
  await sleep(200);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `[cluster-verify] FAILED (${failed})` : "[cluster-verify] PASS");
process.exit(failed ? 1 : 0);
