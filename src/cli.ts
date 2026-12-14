#!/usr/bin/env node
/**
 * rao CLI: setup / devices / doctor / uninstall / run / pair / registry / mcp.
 */
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import {
  existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { DeviceRegistry } from "./devices.js";
import {
  detectAgents, injectAgent, uninstallAgent, SUPPORTED_AGENTS,
} from "./agents.js";
import { remoteHashes } from "./provision.js";
import { runCore } from "./core/main.js";
import {
  ensureCore, findCore, handshake, localApiUrl, stopCore, waitCore, type CoreInfo,
} from "./core/client.js";
import { loadConfig } from "./core/config.js";
import { loadCredentials, rotateCredential } from "./core/credentials.js";
import { saveEnvSnapshot } from "./core/env.js";
import { statePaths } from "./core/paths.js";
import { runStdioBridge } from "./mcp/bridge.js";
import {
  RegistryServer, isLoopbackAddress, registryAdminTokenPath, registryTokenPath,
} from "./registry/server.js";
import { RAO_VERSION } from "./version.js";
import { Command } from "commander";

function selfCliEntry(): string {
  const self = fileURLToPath(import.meta.url);
  try { return realpathSync(self); } catch { return self; }
}

/** the CLI's view of the core: the current CLI version against the core's */
function versionGate(core: CoreInfo, write: boolean): boolean {
  const h = handshake(core.version);
  if (h.ok) return true;
  if (write) {
    process.stderr.write(`[rao] ${h.reason}; ${h.advice}\n`);
    return false;
  }
  process.stderr.write(`[rao] warning: ${h.reason}; ${h.advice}\n`);
  return true;
}

function apiFetch(
  core: CoreInfo,
  path: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  return fetch(`${localApiUrl(core)}${path}`, {
    method: opts.method ?? "GET",
    headers: {
      authorization: `Bearer ${loadCredentials().apiToken}`,
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(30_000),
  });
}

function defaultRdaDir(): string {
  const reg = new DeviceRegistry();
  return reg.settings.rdaDir ?? "$HOME/.rao/runtime";
}

function registryEndpoint(): string {
  const reg = new DeviceRegistry();
  return reg.settings.registry ?? "127.0.0.1:9700";
}

/* ------------------------------------------------------------------ *
 * devices
 * ------------------------------------------------------------------ */
export async function cmdDevicesList(configPath?: string): Promise<number> {
  const reg = new DeviceRegistry(configPath);
  await reg.reload();
  for (const d of await reg.describeAll(true)) {
    const authConfigured = Boolean(d.auth?.password) ? "yes" : "no";
    process.stdout.write(
      `${d.id.padEnd(16)} ${(d.host ?? "-").padEnd(15)}:${String(d.port ?? "-").padEnd(5)} ` +
      `user=${(d.user ?? "-").padEnd(10)} ws=${d.workspace ?? "-"} ` +
      `online=${d.online ? "yes" : "no"} creds=${authConfigured}\n`,
    );
  }
  return 0;
}

function ask(question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, terminal: false });
    rl.question(
      `${question}${defaultValue ? ` [${defaultValue}]` : ""}: `,
      (v) => {
        rl.close();
        resolve(v.trim() || defaultValue || "");
      },
    );
  });
}

export async function cmdDevicesAdd(opts: {
  id?: string; host?: string; port?: string; user?: string;
  password?: string; workspace?: string; yes?: boolean;
  configPath?: string;
}): Promise<number> {
  const reg = new DeviceRegistry(opts.configPath);
  await reg.reload();
  const id = opts.id ?? (await ask("设备 id (如 my-linux-box)"));
  const host = opts.host ?? (await ask("主机地址"));
  const port = Number(opts.port ?? (await ask("端口", "22")));
  const user = opts.user ?? (await ask("SSH 用户"));
  const password = opts.password ?? (await ask("密码"));
  const workspace = opts.workspace ?? (await ask("workspace 路径(远端绝对路径,可空)"));
  const device = {
    id, host, port, user,
    workspace: workspace || undefined,
    maxConcurrentGoals: 2,
    auth: { type: "password" as const, password },
  };
  const path = reg.path;
  let data: { settings?: unknown; devices?: Array<Record<string, unknown>> } = { devices: [] };
  if (existsSync(path)) {
    data = JSON.parse(readFileSync(path, "utf8"));
  }
  data.devices = (data.devices ?? []).filter((d) => d.id !== id);
  data.devices.push(device);
  mkdirSync(dirname(path) || ".", { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
  process.stdout.write(`device ${id} written to ${path}\n`);
  return 0;
}

export async function cmdDevicesRemove(id: string, configPath?: string): Promise<number> {
  const reg = new DeviceRegistry(configPath);
  const path = reg.path;
  const data = JSON.parse(readFileSync(path, "utf8")) as { devices?: Array<Record<string, unknown>> };
  const before = (data.devices ?? []).length;
  data.devices = (data.devices ?? []).filter((d) => d.id !== id);
  writeFileSync(path, JSON.stringify(data, null, 2));
  process.stdout.write(`removed ${before - (data.devices ?? []).length} device(s)\n`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * setup / uninstall
 * ------------------------------------------------------------------ */
async function cmdSetup(agents: string, yes: boolean): Promise<number> {
  const wanted = agents.split(",").map((a) => a.trim()).filter(Boolean);
  const detected = detectAgents();
  process.stdout.write("=== Agent 检测 ===\n");
  for (const d of detected) {
    const state = d.injected ? "已注入" : "未注入";
    process.stdout.write(
      `  ${d.name.padEnd(8)} installed=${d.installed} cli=${d.cliPath ?? "-"} [${state}]\n`,
    );
  }
  const targets = wanted.length
    ? wanted
    : detected.filter((d) => d.installed && d.name !== "codex").map((d) => d.name);
  if (!yes) {
    const ans = await ask(`将注入 MCP+Skill 到: ${targets.join(",")}，继续? [Y/n]`);
    if (ans.trim().toLowerCase() === "n") {
      process.stdout.write("aborted\n");
      return 1;
    }
  }
  let rc = 0;
  for (const name of targets) {
    try {
      const r = injectAgent(name);
      process.stdout.write(`=== 注入 ${name} ===\n`);
      for (const a of r.actions) process.stdout.write(`  - ${a}\n`);
    } catch (err) {
      process.stdout.write(`=== 注入 ${name} 失败: ${String(err)} ===\n`);
      rc = 1;
    }
  }
  return rc;
}

function cmdUninstall(agents: string): number {
  const names = agents.split(",").map((a) => a.trim()).filter(Boolean);
  for (const name of names.length ? names : [...SUPPORTED_AGENTS]) {
    const r = uninstallAgent(name);
    process.stdout.write(`=== 回滚 ${name} ===\n`);
    for (const a of r.actions) process.stdout.write(`  - ${a}\n`);
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 * doctor
 * ------------------------------------------------------------------ */
async function cmdDoctor(): Promise<number> {
  process.stdout.write("=== 本地 Agent ===\n");
  for (const d of detectAgents()) {
    process.stdout.write(
      `  ${d.name.padEnd(8)} installed=${d.installed} injected=${d.injected ? "yes" : "no"}\n`,
    );
  }
  process.stdout.write("=== 设备 ===\n");
  const reg = new DeviceRegistry();
  await reg.reload();
  const rdaDir = defaultRdaDir();
  for (const d of await reg.describeAll(true)) {
    const authConfigured = Boolean(d.auth?.password);
    process.stdout.write(
      `  ${d.id.padEnd(16)} online=${d.online ? "yes" : "no"} auth=${authConfigured ? "yes" : "no"}\n`,
    );
    if (!d.online || !d.host) continue;
    try {
      const device = reg.require(d.id);
      const rh = await remoteHashes(device, device.rdaDir || rdaDir);
      const ok = Object.values(rh).every((v) => Boolean(v));
      process.stdout.write(
        `    RDA 运行时: ${ok ? "就绪" : "缺失/过期（派发时自动补部署）"}\n`,
      );
      const { sshExec } = await import("./transports/ssh2util.js");
      const { stdout } = await sshExec(
        device,
        "which claude 2>/dev/null; which node 2>/dev/null; " +
        "test -f ~/.zcode/server/run/status.json && echo zcode-server",
      );
      const marks = stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean);
      process.stdout.write(`    远端 Agent: ${marks.length ? marks.join(", ") : "claude=✗ node=✗ zcode-server=✗"}\n`);
    } catch (err) {
      process.stdout.write(`    远端检查失败: ${String(err)}\n`);
    }
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 * core lifecycle: start / stop / restart / status (DESIGN-V2 §13, §15.4)
 * ------------------------------------------------------------------ */
async function cmdStart(): Promise<number> {
  const existing = await findCore();
  if (existing) {
    process.stdout.write(
      `rao core is already running (pid ${existing.pid ?? "?"}) on 127.0.0.1:${existing.local}\n`);
    return 0;
  }
  let cfg;
  try {
    cfg = await loadConfig();
  } catch (err) {
    process.stderr.write(`[rao] ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  if (cfg.core.managedBy === "service") {
    process.stderr.write(
      "[rao] rao core is managed by the system service on this machine (core.managedBy=service); " +
      "start it through the service manager\n");
    return 1;
  }
  const child = spawn(process.execPath, [selfCliEntry(), "core", "--quiet"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.on("error", () => { /* waitCore reports the failure */ });
  child.unref();
  const core = await waitCore(15_000);
  if (!core) {
    process.stderr.write(`[rao] rao core did not come up within 15 s; see ${statePaths().log}\n`);
    return 1;
  }
  process.stdout.write(
    `rao core ${core.version} started (pid ${core.pid ?? "?"})\n` +
    `  local API  http://127.0.0.1:${core.local}\n` +
    `  MCP        http://127.0.0.1:${core.mcp}/mcp\n`);
  return 0;
}

async function cmdStop(): Promise<number> {
  const core = await findCore();
  if (!core) {
    process.stdout.write("rao core is not running\n");
    return 0;
  }
  let drainSec = 60;
  try { drainSec = (await loadConfig()).core.drainTimeoutSec; } catch { /* default */ }
  process.stdout.write(
    `stopping rao core (pid ${core.pid ?? "?"}): running goals get up to ${drainSec} s to finish\n`);
  const r = await stopCore(core);
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error}\n`);
    return 1;
  }
  process.stdout.write("rao core stopped\n");
  return 0;
}

async function cmdRestart(): Promise<number> {
  // restart is how a version mismatch is fixed, so it is never refused
  const core = await findCore();
  if (core) {
    const r = await stopCore(core);
    if (!r.ok) {
      process.stderr.write(`[rao] ${r.error}\n`);
      return 1;
    }
  }
  return cmdStart();
}

async function cmdStatus(): Promise<number> {
  const core = await findCore();
  if (!core) {
    process.stdout.write("rao core is not running\n");
    return 1;
  }
  versionGate(core, false); // read: warns only
  let node: Record<string, unknown> | null = null;
  let goals: Array<Record<string, unknown>> = [];
  try {
    const [n, g] = await Promise.all([
      apiFetch(core, "/api/node").then((r) => r.json() as Promise<{ data?: Record<string, unknown> }>),
      apiFetch(core, "/api/goals").then((r) => r.json() as Promise<{ data?: { goals?: Array<Record<string, unknown>> } }>),
    ]);
    node = n.data ?? null;
    goals = g.data?.goals ?? [];
  } catch { /* print what is known */ }
  const server = (node?.server ?? {}) as { url?: string | null; link?: { state?: string } | null };
  const active = goals.filter((g) => !["done", "failed", "timeout", "cancelled"].includes(String(g.state))).length;
  process.stdout.write(
    `rao core ${core.version} running (pid ${core.pid ?? "?"})${core.draining ? " [draining]" : ""}\n` +
    `  local API  http://127.0.0.1:${core.local}\n` +
    `  MCP        http://127.0.0.1:${core.mcp}/mcp\n` +
    `  node       ${String(node?.nodeId ?? "?")} roles=[${((node?.roles as string[] | undefined) ?? []).join(",")}]\n` +
    `  server     ${server.url ?? "not configured"}${server.link ? ` link=${server.link.state}` : ""}\n` +
    `  goals      ${active} active, ${goals.length} in memory\n`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * token rotate / env refresh
 * ------------------------------------------------------------------ */
async function cmdTokenRotate(mcp: boolean): Promise<number> {
  const which = mcp ? "mcp" : "api";
  const core = await findCore();
  if (core) {
    if (!versionGate(core, true)) return 1;
    const res = await apiFetch(core, "/api/admin/token/rotate", {
      method: "POST", body: { which },
    });
    const body = await res.json() as { ok: boolean; error?: { message?: string } };
    if (!body.ok) {
      process.stderr.write(`[rao] ${body.error?.message ?? "token rotation failed"}\n`);
      return 1;
    }
  } else {
    rotateCredential(mcp ? "mcpToken" : "apiToken");
  }
  const creds = loadCredentials();
  process.stdout.write(
    `rotated the ${which === "api" ? "local API" : "MCP"} token` +
    `${core ? "" : " (rao core is not running; the file is read at its next start)"}\n` +
    `  stored in: ${statePaths().credentials}\n` +
    `  new token: ${which === "api" ? creds.apiToken : creds.mcpToken}\n`);
  return 0;
}

async function cmdEnvRefresh(): Promise<number> {
  const handover: { PATH: string; PATHEXT?: string } = { PATH: process.env.PATH ?? "" };
  const pathext = process.env.PATHEXT;
  if (pathext) handover.PATHEXT = pathext;
  if (!handover.PATH) {
    process.stderr.write("[rao] PATH is empty in this shell; nothing captured\n");
    return 1;
  }
  const core = await findCore();
  if (core) {
    if (!versionGate(core, true)) return 1;
    const res = await apiFetch(core, "/api/env/refresh", { method: "POST", body: handover });
    const body = await res.json() as { ok: boolean; error?: { message?: string } };
    if (!body.ok) {
      process.stderr.write(`[rao] ${body.error?.message ?? "env refresh failed"}\n`);
      return 1;
    }
  } else {
    await saveEnvSnapshot(handover);
  }
  process.stdout.write(
    `environment snapshot saved to ${statePaths().env} ` +
    `(PATH${handover.PATHEXT ? " + PATHEXT" : ""})\n`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * run (one-shot remote execution, through the core)
 * ------------------------------------------------------------------ */
async function cmdRun(device: string, command: string, timeoutMs: number): Promise<number> {
  const ensured = await ensureCore({ cliEntry: selfCliEntry() });
  if (!ensured.core) {
    process.stderr.write(`[rao] ${ensured.error}\n`);
    return 1;
  }
  const core = ensured.core;
  if (!versionGate(core, true)) return 1;

  // the device's default workspace comes from the core's device directory
  let workspace: string | undefined;
  try {
    const res = await apiFetch(core, "/api/devices");
    const body = await res.json() as { data?: { devices?: Array<Record<string, unknown>> } };
    const d = body.data?.devices?.find((x) => x.id === device);
    if (typeof d?.workspace === "string" && d.workspace) workspace = d.workspace;
  } catch { /* optional */ }

  const goal: Record<string, unknown> = {
    objective: `rao run: ${command}`,
    agent: "builtin",
    constraints: { timeoutMs, stepTimeoutMs: timeoutMs },
    plan: {
      planner: "main-agent",
      steps: [{
        id: "s1", type: "shell", command,
        success: { exitCode: 0 },
      }],
    },
  };
  if (workspace) goal.workspace = workspace;

  const res = await fetch(`${localApiUrl(core)}/api/goals`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${loadCredentials().apiToken}`,
      "content-type": "application/json",
      "x-rao-client": "rao-run",
    },
    body: JSON.stringify({ operationId: randomUUID(), deviceIds: [device], goal }),
  });
  const body = await res.json() as {
    ok: boolean;
    data?: { goalIds: string[] };
    error?: { code?: string; message?: string; retryable?: boolean };
  };
  if (!body.ok || !body.data?.goalIds?.length) {
    const e = body.error;
    process.stderr.write(`[rao] ${e?.code ? `${e.code}: ` : ""}${e?.message ?? `dispatch failed (${res.status})`}\n`);
    return 1;
  }
  const goalId = body.data.goalIds[0]!;
  process.stdout.write(`[rao] goal ${goalId} dispatched to ${device}\n`);

  const terminal = ["done", "failed", "timeout", "cancelled"];
  const deadline = Date.now() + timeoutMs + 60_000;
  let st: Record<string, unknown> | null = null;
  for (;;) {
    let r: Response;
    try {
      r = await apiFetch(core, `/api/goals/${encodeURIComponent(goalId)}`);
    } catch (err) {
      process.stderr.write(`[rao] lost the core while waiting for ${goalId}: ${String((err as Error)?.message ?? err)}\n`);
      process.stderr.write(`[rao] the goal keeps running if the core does; check with \`rao status\` after it is back\n`);
      return 1;
    }
    const j = await r.json() as { ok: boolean; data?: Record<string, unknown>; error?: { message?: string } };
    if (!j.ok) {
      process.stderr.write(`[rao] ${j.error?.message ?? `status failed (${r.status})`}\n`);
      return 1;
    }
    st = j.data!;
    if (terminal.includes(String(st.state))) break;
    if (Date.now() >= deadline) {
      process.stdout.write(`[rao] goal did not finish in time; state=${String(st.state)} (goalId ${goalId})\n`);
      return 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const res2 = (st.result ?? {}) as { status?: string; summary?: string };
  const status = res2.status ?? String(st.state);
  process.stdout.write(`[rao] status: ${status}\n`);
  if (res2.summary) process.stdout.write(`[rao] summary: ${res2.summary}\n`);
  for (const ev of (st.events as Array<{ kind?: string; data?: Record<string, unknown> }> | undefined) ?? []) {
    if (ev.kind === "step_result" && ev.data?.stdoutTail) {
      process.stdout.write(`[out] ${String(ev.data.stdoutTail).trim()}\n`);
    }
  }
  if (st.error && status !== "success") process.stdout.write(`[rao] error: ${String(st.error)}\n`);
  return status === "success" ? 0 : 1;
}

/* ------------------------------------------------------------------ *
 * registry (standalone 服务端) + pair (一次性配对码)
 * ------------------------------------------------------------------ */
async function cmdRegistryRun(
  port: number,
  webPort?: number,
  webPublic = false,
): Promise<number> {
  // Noise 静态密钥：首次启动自动生成并持久化（配对后链路 E2EE 用）
  const stateDir = process.env.RAO_STATE_DIR ?? join(homedir(), ".rao");
  const keyPath = join(stateDir, "registry-noise.json");
  let noiseStatic: { priv: string; pub: string };
  try {
    noiseStatic = JSON.parse(readFileSync(keyPath, "utf8")) as { priv: string; pub: string };
  } catch {
    const { x25519Generate } = await import("./runtime/noise.mjs");
    const kp = x25519Generate();
    noiseStatic = {
      priv: kp.priv.toString("base64"),
      pub: kp.pub.toString("base64"),
    };
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(keyPath, JSON.stringify(noiseStatic, null, 2));
  }
  const server = new RegistryServer({
    port,
    noiseStatic: {
      priv: Buffer.from(noiseStatic.priv, "base64"),
      pub: Buffer.from(noiseStatic.pub, "base64"),
    },
  });
  const bound = await server.start(port);
  let webBound: number | null = null;
  if (webPort !== undefined) {
    webBound = await server.startWeb(webPort, webPublic);
  }
  process.stdout.write(
    `rao registry listening on 0.0.0.0:${bound}\n` +
    `  token:       ${server.enrollmentToken}  (${registryTokenPath()})\n` +
    `  admin token: ${server.adminToken}  (${registryAdminTokenPath()}; 仅本机管理命令使用，不要下发给节点)\n` +
    `  noise: ${keyPath}\n` +
    (webBound !== null
      ? `  web:   http://127.0.0.1:${webBound}/  (read-only; ${webPublic ? "0.0.0.0" : "localhost only"})\n`
      : ""));
  const iv = setInterval(() => { /* keep alive */ }, 60_000);
  iv.unref?.();
  process.on("SIGTERM", () => { server.stop(); process.exit(0); });
  process.on("SIGINT", () => { server.stop(); process.exit(0); });
  await new Promise<{ __keepAlive: true }>(() => new Promise(() => { /* never */ }));
  return 0;
}

function dialOneShot(
  port: number, msg: Record<string, unknown>, host = "127.0.0.1",
): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const guard = setTimeout(
      () => {
        sock.destroy();
        resolve({ type: "error", message: "registry unreachable" });
      }, 5000);
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => { /* handled via guard */ });
    rl.on("line", (raw) => {
      clearTimeout(guard);
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("error", () => {
      clearTimeout(guard);
      resolve({ type: "error", message: "registry unreachable" });
    });
    sock.on("connect", () => {
      sock.write(JSON.stringify(msg) + "\n");
    });
  });
}

/** 管理类一次性命令（pair-create / node-revoke）只被回环来源接受，
 *  所以端点必须是本机；返回 null 并已打印原因时表示不可用。 */
function adminEndpoint(endpoint: string): { host: string; port: number } | null {
  const [rawHost, portStr] = endpoint.split(":");
  const host = rawHost === "localhost" ? "127.0.0.1" : (rawHost || "127.0.0.1");
  if (!isLoopbackAddress(host)) {
    process.stdout.write(
      `管理命令只能在 registry 所在机器上执行（${endpoint} 不是回环地址）；` +
      `请登录该机器后重试，或改用 --registry 127.0.0.1:<port>\n`);
    return null;
  }
  return { host, port: Number(portStr) || 9700 };
}

function readAdminToken(): string | null {
  try {
    const tok = readFileSync(registryAdminTokenPath(), "utf8").trim();
    if (tok) return tok;
  } catch { /* none */ }
  process.stdout.write(
    `找不到管理令牌 (${registryAdminTokenPath()})；它由 rao registry 首次启动时生成\n`);
  return null;
}

async function cmdPair(
  nodeId: string, rolesCsv: string, endpoint: string,
): Promise<number> {
  const roles = rolesCsv.split(",").map((s) => s.trim()).filter(Boolean);
  const target = adminEndpoint(endpoint);
  if (!target) return 1;
  const adminToken = readAdminToken();
  if (adminToken === null) return 1;
  const reply = await dialOneShot(target.port, {
    cmd: "pair-create", adminToken, nodeId, roles,
  }, target.host);
  if (reply?.type !== "pair-code") {
    process.stdout.write(`配对失败: ${JSON.stringify(reply)}\n`);
    return 1;
  }
  process.stdout.write(
    `配对码: ${reply.code}  (nodeId=${reply.nodeId}, roles=${JSON.stringify(reply.roles)}, 5 分钟内有效)\n` +
    `在设备上执行:\n` +
    `  node rda_daemon.mjs pair --master ${endpoint} --node-id ${reply.nodeId} --code ${reply.code}\n`);
  return 0;
}

/** 撤销一个已配对节点：其身份不能再用、在线链路立即断开。恢复只能靠
 *  重新配对（换新码）或 `--restore`（同一把密钥重新放行）。 */
async function cmdRevoke(
  nodeId: string, restore: boolean, endpoint: string,
): Promise<number> {
  const target = adminEndpoint(endpoint);
  if (!target) return 1;
  const adminToken = readAdminToken();
  if (adminToken === null) return 1;
  const verb = restore ? "恢复" : "撤销";
  const reply = await dialOneShot(target.port, {
    cmd: restore ? "node-restore" : "node-revoke", adminToken, nodeId,
  }, target.host);
  if (reply?.type !== (restore ? "restored" : "revoked")) {
    process.stdout.write(`${verb}失败: ${JSON.stringify(reply)}\n`);
    return 1;
  }
  process.stdout.write(restore
    ? `已恢复节点 ${reply.nodeId}（同一把配对密钥重新放行）\n`
    : `已撤销节点 ${reply.nodeId}：其链路已断开，该身份不能再注册；` +
      `要重新接入请重新配对，或执行 rao revoke ${reply.nodeId} --restore\n`);
  return 0;
}

/* ------------------------------------------------------------------ *
 * mcp (stdio bridge to the core, DESIGN-V2 §9.2)
 * ------------------------------------------------------------------ */
async function cmdMcp(): Promise<number> {
  // §13.6: no core -> start one (unless a service manages it)
  const ensured = await ensureCore({ cliEntry: selfCliEntry() });
  if (!ensured.core) {
    process.stderr.write(`[rao-mcp] ${ensured.error}\n`);
    return 1;
  }
  const creds = loadCredentials();
  return runStdioBridge(ensured.core, creds.mcpToken);
}

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */
function parseNum(v: string): number {
  return Number(v);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const program = new Command();
  program
    .name("rao")
    .description("Remote Agent Orchestrator — local agent controls semi-autonomous agents on remote devices")
    .version(`rao ${RAO_VERSION}`);

  program
    .command("setup")
    .description("检测 Agent 并注入 MCP+Skill")
    .option("--agents <list>", "逗号分隔: zcode,claude（默认自动）")
    .option("--yes", "免确认", false)
    .action(async (opts: { agents?: string; yes: boolean }) => {
      process.exitCode = await cmdSetup(opts.agents ?? "", opts.yes);
    });

  const dev = program
    .command("devices")
    .description("远程设备配置管理");
  dev
    .command("list")
    .action(async () => {
      process.exitCode = await cmdDevicesList();
    });
  dev
    .command("add")
    .option("--id <id>").option("--host <host>").option("--port <port>")
    .option("--user <user>").option("--password <pw>")
    .option("--workspace <ws>").option("--yes", "免确认", false)
    .action(async (opts) => {
      process.exitCode = await cmdDevicesAdd(opts);
    });
  dev
    .command("remove")
    .argument("<id>")
    .action(async (id: string) => {
      process.exitCode = await cmdDevicesRemove(id);
    });

  program
    .command("doctor")
    .description("诊断：Agent/设备/远端能力")
    .action(async () => {
      process.exitCode = await cmdDoctor();
    });

  program
    .command("uninstall")
    .description("回滚注入")
    .option("--agents <list>", "逗号分隔（默认全部）")
    .action((opts: { agents?: string }) => {
      process.exitCode = cmdUninstall(opts.agents ?? "");
    });

  program
    .command("run")
    .description("一条命令在远程设备上执行并等待结果")
    .requiredOption("--device <id>")
    .option("--timeout-ms <n>", "整目标超时", parseNum, 300000)
    .argument("<command>", "要在远端执行的 shell 命令")
    .action(async (command: string, opts: { device: string; timeoutMs: number }) => {
      process.exitCode = await cmdRun(opts.device, command, opts.timeoutMs);
    });

  program
    .command("registry")
    .description("启动注册路由服务端（扁平模式；LAN 场景可架在发起节点本机）")
    .option("--port <n>", "节点链接监听端口", parseNum, 9700)
    .option("--web <n>", "只读状态页端口（默认不启用）", parseNum)
    .option("--web-public", "状态页绑定 0.0.0.0（默认仅 127.0.0.1）", false)
    .action(async (opts: { port: number; web?: number; webPublic: boolean }) => {
      process.exitCode = await cmdRegistryRun(
        opts.port, opts.web, opts.webPublic);
    });

  program
    .command("pair")
    .description("生成设备配对一次性码（在设备上执行 rda_daemon.mjs pair 完成配对；本机管理命令）")
    .requiredOption("--node <id>", "要配对的 nodeId")
    .option("--roles <list>", "授予的角色位（默认 execute）", "execute")
    .option("--registry <host:port>", "registry 端点（默认 settings.registry 或 127.0.0.1:9700）")
    .action(async (opts: { node: string; roles: string; registry?: string }) => {
      process.exitCode = await cmdPair(
        opts.node, opts.roles, opts.registry ?? registryEndpoint());
    });

  program
    .command("revoke")
    .description("撤销已配对节点（断开其链路、拒绝其注册；本机管理命令）")
    .argument("<nodeId>", "要撤销的节点")
    .option("--restore", "恢复（放行同一把配对密钥）", false)
    .option("--registry <host:port>", "registry 端点（默认 settings.registry 或 127.0.0.1:9700）")
    .action(async (nodeId: string, opts: { restore: boolean; registry?: string }) => {
      process.exitCode = await cmdRevoke(
        nodeId, opts.restore, opts.registry ?? registryEndpoint());
    });

  program
    .command("core")
    .description("启动 rao core：每台机器一个的常驻进程（本地 API、MCP、节点链路、goal 与回执）")
    .option("--quiet", "除错误外不输出（服务管理器托管时用）", false)
    .action(async (opts: { quiet: boolean }) => {
      process.exitCode = await runCore({ quiet: opts.quiet });
    });

  program
    .command("start")
    .description("后台启动 rao core 并等它就绪")
    .action(async () => {
      process.exitCode = await cmdStart();
    });

  program
    .command("stop")
    .description("停止 rao core（drain：等进行中的 goal 结束，超时后取消并回收）")
    .action(async () => {
      process.exitCode = await cmdStop();
    });

  program
    .command("restart")
    .description("重启 rao core（drain 旧进程，再以当前 CLI 的版本启动）")
    .action(async () => {
      process.exitCode = await cmdRestart();
    });

  program
    .command("status")
    .description("显示 rao core 的运行状态")
    .action(async () => {
      process.exitCode = await cmdStatus();
    });

  const token = program
    .command("token")
    .description("本地凭据管理");
  token
    .command("rotate")
    .description("轮换本地 API token（--mcp 轮换 MCP token）；运行中的 core 立即生效")
    .option("--mcp", "轮换 MCP 客户端的 token", false)
    .action(async (opts: { mcp: boolean }) => {
      process.exitCode = await cmdTokenRotate(opts.mcp);
    });

  const env = program
    .command("env")
    .description("工具环境快照（服务启动拿不到用户 profile 的 PATH）");
  env
    .command("refresh")
    .description("把当前 shell 的 PATH（Windows 含 PATHEXT）写入 core/env.json")
    .action(async () => {
      process.exitCode = await cmdEnvRefresh();
    });

  program
    .command("mcp")
    .description("MCP stdio 桥：把 stdio 转发到本机 core 的 MCP 端点（127.0.0.1:9731/mcp）；桥内不构造编排器")
    .option("--stdio", "显式使用 stdio（默认）", false)
    .action(async () => {
      process.exitCode = await cmdMcp();
    });

  await program.parseAsync(argv, { from: "user" });
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

/**
 * 入口守卫：npm install -g / npm link 把 dist/cli.js 经 SYMLINK 暴露为
 * 全局命令，此时 process.argv[1] 是链接路径、import.meta.url 是真实路径，
 * 直接字符串比较会失败（进程静默退出 = 空壳命令）。必须比较 REAL 路径。
 */
export function isDirectRun(): boolean {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
