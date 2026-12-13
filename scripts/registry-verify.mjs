/**
 * 跨机 Registry 模式验证闸门（v1.1.5+）
 *
 * 报告背景：跨机 EXECUTOR 在派发后链路 EPIPE 且不自愈，本地回环无法暴露。
 * 本脚本用**真实网络接口**跑完整链路：
 *   Registry(本机) + 远程 EXECUTOR(SSH 可达设备) + 本机 INITIATOR
 * 流程：部署运行时 → 配对(execute) → 启动节点 daemon → 本机配对(initiate)
 *       → 静置 idle-ms（复现"空闲后首次写入"）→ 派发 goal → collect
 *       → 再派发第二个 goal（证明链路未断、可复用）
 *
 * 用法：
 *   node scripts/registry-verify.mjs --device <device-id> [--port 9750]
 *                                    [--idle-ms 30000] [--no-idle]
 * 依赖：config/devices.json 中该设备配置（SSH 密码认证）；设备已装 Node ≥ 18。
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { DeviceRegistry } from "../dist/devices.js";
import { Orchestrator } from "../dist/orchestrator.js";
import {
  MultiTransport, RegistryServer, RegistryTransport,
} from "../dist/registry/server.js";
import { RegistryClient } from "../dist/registry/client.js";
import { x25519Generate } from "../src/runtime/noise.mjs";
import {
  connectClient, execOn, sftpPutFiles, sshExec,
} from "../dist/transports/ssh2util.js";

/* ---------------- args ---------------- */
const argv = process.argv.slice(2);
function flag(name, dflt) {
  const i = argv.indexOf(name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}
const deviceId = flag("--device");
const PORT = Number(flag("--port", 9750));
const idleMs = argv.includes("--no-idle") ? 0 : Number(flag("--idle-ms", 30000));

function localIp() {
  for (const list of Object.values(networkInterfaces())) {
    for (const n of list ?? []) {
      if (n.family === "IPv4" && !n.internal) return n.address;
    }
  }
  throw new Error("no non-internal IPv4 interface found");
}

/* ---------------- registry on real NIC ---------------- */
const dir = mkdtempSync(join(tmpdir(), "rao-regverify-"));
process.env.RAO_STATE_DIR = dir;
const reg = new RegistryServer({ port: 0, noiseStatic: x25519Generate() });
const port = await reg.start(PORT);
const IP = localIp();
console.log(`[verify] registry on 0.0.0.0:${port}, local ip ${IP}`);

function dial(msg) {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("line", (raw) => { try { resolve(JSON.parse(raw)); } catch { /* skip */ } });
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    setTimeout(() => resolve(null), 5000);
  });
}

let remoteReady = false;
let initiator = null;
const cleanup = async () => {
  try {
    if (remoteReady) {
      await sshExec(DEV, "pkill -f '[r]da_daemon.mjs' || true", 10000);
      await sshExec(DEV, "rm -f ~/.rao/node-key.json ~/.rao/daemon.json", 10000);
    }
  } catch { /* best effort */ }
  try { initiator?.stop(); } catch { /* ignore */ }
  try { reg.stop(); } catch { /* ignore */ }
  try {
    const { rmSync } = await import("node:fs");
    rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
};

/* ---------------- device config ---------------- */
const devices = new DeviceRegistry();
await devices.reload();
const DEV = devices.get(deviceId);
if (!DEV) {
  console.error(`[verify] device '${deviceId}' not found in config/devices.json`);
  await cleanup();
  process.exit(2);
}
let RDA_DIR = DEV.rdaDir;
if (!RDA_DIR) {
  const homeOut = await sshExec(DEV, "echo $HOME", 10000);
  RDA_DIR = `${homeOut.stdout.trim()}/.rao/runtime`;
}
const sshDev = {
  id: DEV.id, host: DEV.host, port: DEV.port, user: DEV.user,
  auth: DEV.auth,
};

try {
  /* 1) 部署最新运行时 */
  const ssh = await connectClient(sshDev);
  await execOn(ssh, `mkdir -p ${RDA_DIR}`, 10000);
  await sftpPutFiles(ssh, ["rda.mjs", "protocol.mjs", "rda_daemon.mjs", "noise.mjs"].map((f) => ({
    localPath: `dist/runtime/${f}`,
    remotePath: `${RDA_DIR}/${f}`,
  })));
  ssh.end();
  console.log("[verify] runtime deployed");

  /* 2) 配对 + 启动远程 EXECUTOR（pair-create 是本机管理命令：管理令牌） */
  const pc = await dial({
    cmd: "pair-create", adminToken: reg.adminToken,
    nodeId: DEV.id, roles: ["execute"],
  });
  const pairOut = await sshExec(sshDev,
    `cd ${RDA_DIR} && node rda_daemon.mjs pair --master ${IP}:${port} ` +
    `--node-id ${DEV.id} --code ${pc.code}`, 20000);
  if (!pairOut.stdout.includes('"paired"')) {
    throw new Error(`executor pair failed: ${pairOut.stdout.slice(0, 200)}`);
  }
  await sshExec(sshDev, "pkill -f '[r]da_daemon.mjs' || true", 10000);
  // 清空 daemon.log：避免历史条目污染"链路是否中断"的判定
  await sshExec(sshDev, "rm -f ~/.rao/daemon.log", 10000);
  await new Promise((r) => setTimeout(r, 1000));
  const startOut = await sshExec(sshDev,
    `cd ${RDA_DIR} && node rda_daemon.mjs start --master ${IP}:${port} && sleep 2 && node rda_daemon.mjs ping`,
    30000);
  if (!startOut.stdout.includes("alive")) {
    throw new Error(`executor daemon did not start: ${startOut.stdout.slice(0, 200)}`);
  }
  remoteReady = true;
  console.log("[verify] remote executor registered");

  /* 3) 本机配对 INITIATOR */
  const pc2 = await dial({
    cmd: "pair-create", adminToken: reg.adminToken,
    nodeId: "pc-init", roles: ["initiate"],
  });
  const initHome = join(dir, "init-home");
  const pair2 = spawn(process.execPath, ["dist/runtime/rda_daemon.mjs", "--home", initHome,
    "pair", "--master", `127.0.0.1:${port}`, "--node-id", "pc-init", "--code", pc2.code], { stdio: "pipe" });
  await new Promise((r) => pair2.on("close", r));
  const nk = JSON.parse(readFileSync(join(initHome, "node-key.json"), "utf8"));
  initiator = new RegistryClient({
    endpoint: `127.0.0.1:${port}`, nodeId: "pc-init",
    token: reg.enrollmentToken, noiseKey: nk,
  });
  initiator.start();
  const linkDeadline = Date.now() + 8000;
  while (!initiator.linkAlive() && Date.now() < linkDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!initiator.linkAlive()) throw new Error("initiator link did not come up");
  console.log("[verify] local initiator registered");

  /* 4) orchestrator over registry */
  const devicesJson = join(dir, "devices.json");
  writeFileSync(devicesJson, JSON.stringify({ settings: {}, devices: [] }));
  const regDevices = new DeviceRegistry(devicesJson, { mergeNodes: false });
  await regDevices.reload();
  regDevices.setRegistryNodes([
    { id: DEV.id, transport: "node", source: "registry",
      execution: { executor: true, is_agent: false } },
  ]);
  const orch = new Orchestrator({
    registry: regDevices,
    transport: new MultiTransport(
      { openSession: async () => { throw new Error("ssh unused in registry mode"); } },
      new RegistryTransport(initiator),
    ),
    runsDir: join(dir, "runs"),
    maxConcurrentGoals: 2,
  });

  async function dispatchAndCollect(tag) {
    const [d] = orch.dispatch([DEV.id], {
      protocol: "rao/1",
      objective: `registry verify: ${tag}`,
      agent: "builtin",
      constraints: { timeoutMs: 30000 },
      plan: { planner: "main-agent", steps: [{
        id: "s1", type: "shell", command: `echo ${tag}-ok`,
        success: { exitCode: 0, stdoutContains: `${tag}-ok` },
      }] },
    });
    const report = await orch.collect([d.goalId], 30000);
    const row = report.matrix[0];
    console.log(`[verify] ${tag}: status=${row.status} summary=${row.summary}`);
    return row.status;
  }

  /* 5) 静置后派发（复现报告时序） */
  if (idleMs > 0) {
    console.log(`[verify] idling ${idleMs}ms before first dispatch...`);
    await new Promise((r) => setTimeout(r, idleMs));
  }
  const s1 = await dispatchAndCollect("first");
  if (s1 !== "success") throw new Error(`first dispatch failed: ${s1}`);

  /* 6) 第二次派发：证明链路在首次业务写入后仍然存活且可复用 */
  const s2 = await dispatchAndCollect("second");
  if (s2 !== "success") throw new Error(`second dispatch failed: ${s2}`);

  const tail = await sshExec(sshDev,
    "tail -20 ~/.rao/daemon.log | grep -E 'registered|lost|heartbeat|rejected' || true", 15000);
  const lost = (tail.stdout.match(/master link lost/g) ?? []).length;
  console.log(`[verify] daemon link-lost entries in tail: ${lost}`);
  if (lost > 0) {
    console.log(tail.stdout.trim());
    throw new Error("link was lost during verification");
  }

  await cleanup();
  console.log("\n=== REGISTRY CROSS-MACHINE VERIFICATION PASSED ===");
  process.exit(0);
} catch (err) {
  console.error(`[verify] FAILED: ${err.message}`);
  await cleanup();
  process.exit(1);
}
