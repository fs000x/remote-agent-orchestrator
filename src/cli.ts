#!/usr/bin/env node
/**
 * rao CLI.
 *
 * Node side (v2): core / start / stop / restart / status / run / mcp /
 * token rotate / env refresh / join / setup / uninstall / doctor.
 * Server side (v2): server [run] / server init / status / nodes / bundle /
 * revoke / admin-reset / audit  (`rao registry` stays as an alias of
 * `rao server`).
 */
import { connect } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { isAbsPath } from "./protocol.js";
import {
  detectAgents, injectAgent, uninstallAgent, SUPPORTED_AGENTS,
} from "./agents.js";
import { runCore } from "./core/main.js";
import {
  ensureCore, findCore, handshake, localApiUrl, stopCore, waitCore, type CoreInfo,
} from "./core/client.js";
import { loadConfig, saveConfig } from "./core/config.js";
import { loadCredentials, saveCredentials } from "./core/credentials.js";
import { saveEnvSnapshot } from "./core/env.js";
import { formatMigrateReport, migrateState } from "./core/migrate.js";
import { isExpired, parseJoinBundle, ROLES } from "./core/join.js";
import { NODE_ID_PATTERN } from "./core/config.js";
import { statePaths } from "./core/paths.js";
import { writeFileAtomic } from "./core/jsonfile.js";
import { runStdioBridge } from "./mcp/bridge.js";
import {
  RegistryServer, defaultServerConfig, initServerData, loadServerConfig, parseServerConfig, serverPaths,
  type ServerPaths,
} from "./registry/server.js";
import {
  defaultServerConfigPath, defaultServerDataDir, installService, resolveServiceUser, serviceControl,
  uninstallService,
  type ServiceReport, type ServiceRole,
} from "./service/installers.js";
import { runDoctorReport } from "./core/doctor.js";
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

/* ------------------------------------------------------------------ *
 * setup / uninstall (agent MCP entry + skill)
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
 * ui (open the local UI with the token in the URL fragment, §10.2)
 * ------------------------------------------------------------------ */
async function cmdUi(noOpen: boolean): Promise<number> {
  const ensured = await ensureCore({ cliEntry: selfCliEntry() });
  if (!ensured.core) {
    process.stderr.write(`[rao] ${ensured.error}\n`);
    return 1;
  }
  const creds = loadCredentials();
  const url = `http://127.0.0.1:${ensured.core.local}/#token=${creds.apiToken}`;
  process.stdout.write(`rao UI: ${url}\n`);
  if (!noOpen) {
    try {
      if (process.platform === "win32") {
        spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true, windowsHide: true }).unref();
      } else if (process.platform === "darwin") {
        spawn("open", [url], { stdio: "ignore", detached: true }).unref();
      } else {
        spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
      }
    } catch { /* the URL is printed above */ }
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 * doctor (DESIGN-V2 §13.7)
 * ------------------------------------------------------------------ */
async function cmdDoctor(): Promise<number> {
  process.stdout.write("=== 本地 Agent ===\n");
  for (const d of detectAgents()) {
    process.stdout.write(
      `  ${d.name.padEnd(8)} installed=${d.installed} injected=${d.injected ? "yes" : "no"}\n`,
    );
  }
  const report = await runDoctorReport();
  process.stdout.write("=== rao ===\n");
  for (const c of report.checks) {
    const mark = c.level === "fail" ? "FAIL" : c.level === "warn" ? "warn" : "ok  ";
    process.stdout.write(`  [${mark}] ${c.name}: ${c.detail}\n`);
    if (c.hint) process.stdout.write(`         -> ${c.hint}\n`);
  }
  return report.failed > 0 ? 1 : 0;
}

/* ------------------------------------------------------------------ *
 * core lifecycle: start / stop / restart / status
 * ------------------------------------------------------------------ */
async function serviceRoleAction(
  role: ServiceRole, action: "start" | "stop" | "restart" | "status",
): Promise<number> {
  const r = await serviceControl(role, action);
  if (action === "status") {
    process.stdout.write(r.out ? (r.out.endsWith("\n") ? r.out : `${r.out}\n`) : (r.ok ? "active\n" : `${r.err}\n`));
  } else {
    process.stdout.write(`service ${role}: ${action} ${r.ok ? "ok" : "FAILED"}\n`);
    if (!r.ok) process.stderr.write(`[rao] ${(r.err || r.out).trim()}\n`);
  }
  return r.ok ? 0 : 1;
}

async function cmdStart(opts: { role?: string } = {}): Promise<number> {
  if (opts.role === "server") return serviceRoleAction("server", "start");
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
    const r = await serviceControl("node", "start");
    if (!r.ok) {
      process.stderr.write(`[rao] service start failed: ${(r.err || r.out).trim()}\n(if the core is unhealthy use the platform's service manager / logs)\n`);
      return 1;
    }
    const core = await waitCore(10_000);
    if (!core) {
      process.stderr.write("[rao] the service was asked to start; the core is not answering yet\n");
      return 1;
    }
    process.stdout.write(
      `rao core ${core.version} started by the service (pid ${core.pid ?? "?"})\n` +
      `  local API  http://127.0.0.1:${core.local}\n` +
      `  MCP        http://127.0.0.1:${core.mcp}/mcp\n`);
    return 0;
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

async function cmdStop(opts: { role?: string } = {}): Promise<number> {
  if (opts.role === "server") return serviceRoleAction("server", "stop");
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

async function cmdRestart(opts: { role?: string } = {}): Promise<number> {
  if (opts.role === "server") return serviceRoleAction("server", "restart");
  const core = await findCore();
  if (core) {
    const r = await stopCore(core);
    if (!r.ok) {
      process.stderr.write(`[rao] ${r.error}\n`);
      return 1;
    }
  }
  return cmdStart({});
}

async function cmdStatus(opts: { role?: string } = {}): Promise<number> {
  if (opts.role === "server") return serviceRoleAction("server", "status");
  const core = await findCore();
  if (!core) {
    process.stdout.write("rao core is not running\n");
    try {
      if ((await loadConfig()).core.managedBy === "service") {
        const r = await serviceControl("node", "status");
        process.stdout.write(`service: ${r.ok ? "active" : "inactive/inactive or not installed"}\n`);
      }
    } catch { /* no config */ }
    return 1;
  }
  versionGate(core, false);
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
    `  server     ${server.url ?? "not joined"}${server.link ? ` link=${server.link.state}` : ""}\n` +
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
    const creds = loadCredentials();
    creds[which === "api" ? "apiToken" : "mcpToken"] = (await import("./core/credentials.js")).generateToken();
    saveCredentials(creds);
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
 * join (rao-join:// bundle, DESIGN-V2 §7)
 * ------------------------------------------------------------------ */
async function cmdJoin(bundleText: string, yes: boolean): Promise<number> {
  let bundle;
  try {
    bundle = parseJoinBundle(bundleText);
  } catch (err) {
    process.stderr.write(`[rao] ${(err as Error)?.message ?? err}\n`);
    return 1;
  }
  if (isExpired(bundle)) {
    process.stderr.write(`[rao] JOIN_TOKEN_EXPIRED: this bundle expired; ask for a new one\n`);
    return 1;
  }
  const cfg = await loadConfig();
  const creds = loadCredentials();
  process.stdout.write(
    `加入 server ${bundle.srv}\n` +
    `  server 指纹  ${bundle.fp}\n` +
    `  nodeId       ${bundle.nid}\n` +
    `  roles        [${bundle.roles.join(", ")}]\n` +
    `  token 有效期 至 ${new Date(bundle.exp * 1000).toISOString()}（单次使用）\n`);
  if (bundle.roles.includes("execute")) {
    process.stdout.write(
      "注意：本机将执行其它节点派来的 goal。\n" +
      `  workspace 白名单当前: [${cfg.executor.workspace.allow.join(", ")}]` +
      `${cfg.executor.workspace.allow.length ? "" : "（空 = 所有 goal 被拒绝）"}\n` +
      `  default workspace: "${cfg.executor.workspace.default}"，initiators: ${
        cfg.executor.initiators === "*" ? "*" : JSON.stringify(cfg.executor.initiators)
      }，agents: [${cfg.executor.agents.join(", ")}]\n` +
      `  白名单不是沙箱：它只防派错目录。接入后用 rao status 或编辑 ${statePaths().config} 调整 executor.*。\n`);
  }
  if (!yes) {
    const ans = await ask("写入节点身份与配置? [y/N]");
    if (!/^y(es)?$/i.test(ans)) {
      process.stdout.write("aborted\n");
      return 1;
    }
  }
  // keep an existing keypair when re-enrolling the same nodeId; a different
  // nodeId gets a fresh identity
  let priv = creds.priv, pub = creds.pub;
  if (!priv || !pub || creds.nodeId !== bundle.nid) {
    const { x25519Generate } = await import("./runtime/noise.mjs") as {
      x25519Generate(): { priv: Buffer; pub: Buffer };
    };
    const kp = x25519Generate();
    priv = kp.priv.toString("base64");
    pub = kp.pub.toString("base64");
  }
  creds.nodeId = bundle.nid;
  creds.priv = priv;
  creds.pub = pub;
  creds.serverPub = bundle.pub;
  creds.roles = [...bundle.roles];
  creds.enrollToken = bundle.tok;
  saveCredentials(creds);
  cfg.node.name = bundle.nid;
  cfg.node.roles = [...bundle.roles];
  cfg.server.url = bundle.srv;
  await saveConfig(cfg);
  process.stdout.write(
    `已写入 ${statePaths().credentials} 与 ${statePaths().config}\n` +
    (await findCore() ? "rao core 正在运行：执行 `rao restart` 让新身份生效\n" : "执行 `rao start` 启动 core\n"));
  return 0;
}

/* ------------------------------------------------------------------ *
 * server (standalone, DESIGN-V2 §14)
 * ------------------------------------------------------------------ */
function serverDataDir(opts: { dataDir?: string; config?: string; home?: string }): string {
  if (opts.home) return opts.home;
  if (opts.dataDir) return opts.dataDir;
  if (opts.config) return dirname(opts.config);
  return serverPaths().dir;
}

/* ------------------------------------------------------------------ *
 * service install / uninstall (DESIGN-V2 §13)
 * ------------------------------------------------------------------ */
function printServiceReport(r: ServiceReport, dryRun: boolean): void {
  process.stdout.write(`rao service ${r.role} on ${r.platform}${dryRun ? " (dry run)" : ""}: ${r.ok ? "ok" : "FAILED"}\n`);
  for (const a of r.artifacts) {
    process.stdout.write(`  file: ${a.path}${dryRun ? ` (${a.content.length} bytes)` : ""}\n`);
  }
  for (const a of r.actions) process.stdout.write(`  run:  ${a}\n`);
  for (const n of r.notes) process.stdout.write(`  note: ${n}\n`);
  if (r.error) process.stdout.write(`  error: ${r.error}\n`);
  if (dryRun && r.artifacts.length) {
    process.stdout.write(`\n--- ${r.artifacts[0]!.path} ---\n${r.artifacts[0]!.content}\n`);
  }
}

async function cmdServiceInstall(opts: {
  role?: string; at?: string; account?: string; dataDir?: string; config?: string;
  home?: string; dryRun?: boolean; taskName?: string;
}): Promise<number> {
  const role: ServiceRole = opts.role === "server" ? "server" : "node";
  let user = "";
  if (role === "node") {
    const resolved = resolveServiceUser(process.env, {
      platform: process.platform,
      ...(opts.account ? { account: opts.account } : {}),
    });
    if (!resolved.user) {
      process.stderr.write(`[rao] ${resolved.error}\n`);
      return 1;
    }
    user = resolved.user;
  }
  // --home points this CLI at the node's state directory too (config and
  // the env snapshot live there), not only the unit's ExecStart
  if (opts.home && role === "node") process.env.RAO_STATE_DIR = resolve(opts.home);
  const stateDir = opts.home ?? statePaths().root;
  const absStateDir = resolve(stateDir);
  const isRootPosix = process.platform !== "win32"
    && typeof process.getuid === "function" && process.getuid() === 0;
  const handBackStateDir = (): void => {
    if (!isRootPosix || !user) return;
    try {
      execFileSync("chown", ["-R", user, absStateDir], { stdio: "ignore" });
    } catch (err) {
      process.stderr.write(`[rao] warning: chown -R ${user} ${absStateDir} failed: ${String((err as Error)?.message ?? err)}\n`);
    }
  };
  const cliPath = selfCliEntry();
  if (role === "node") {
    let cfg;
    try {
      cfg = await loadConfig();
    } catch (err) {
      process.stderr.write(`[rao] ${String((err as Error)?.message ?? err)}\n`);
      return 1;
    }
    // the installer runs in the user's shell: capture PATH (+PATHEXT) for
    // services that start without a profile environment (§13.5)
    const handover: { PATH: string; PATHEXT?: string } = { PATH: process.env.PATH ?? "" };
    if (process.env.PATHEXT) handover.PATHEXT = process.env.PATHEXT;
    if (handover.PATH && !opts.dryRun) await saveEnvSnapshot(handover, statePaths().env);
    const existing = await findCore();
    if (existing && !opts.dryRun) {
      process.stdout.write("stopping the running core before handing it to the service manager\n");
      const r = await stopCore(existing);
      if (!r.ok) {
        process.stderr.write(`[rao] ${r.error}\n`);
        return 1;
      }
    }
    // write managedBy BEFORE the manager starts the unit (so a root-written
    // config is chowned by the installer before launchd/systemd runs the
    // core); a failed install restores the previous value below
    const previousManagedBy = cfg.core.managedBy;
    if (!opts.dryRun) {
      cfg.core.managedBy = "service";
      await saveConfig(cfg);
    }
    const report = await installService({
      role: "node", platform: process.platform, stateDir: absStateDir, cliPath,
      user, at: opts.at === "startup" ? "startup" : "logon", account: opts.account,
      dryRun: opts.dryRun === true, isRoot: isRootPosix,
      ...(opts.taskName ? { taskName: opts.taskName } : {}),
    });
    printServiceReport(report, opts.dryRun === true);
    if (!report.ok) {
      if (!opts.dryRun) {
        // a failed install must not leave managedBy=service behind (it would
        // break `rao start`), nor leave root-owned files from saveEnvSnapshot
        if (previousManagedBy !== "service") {
          cfg.core.managedBy = previousManagedBy;
          try { await saveConfig(cfg); } catch { /* best effort */ }
        }
        handBackStateDir();
      }
      return 1;
    }
    if (!opts.dryRun) {
      // root installs (macOS LaunchDaemon) already chowned the state dir
      // before bootstrap; repeat here as a safety net for other POSIX paths
      handBackStateDir();
      const core = await waitCore(5000);
      if (core) process.stdout.write(`rao core ${core.version} is running under the service manager (pid ${core.pid ?? "?"})\n`);
      else process.stdout.write("service installed; the core did not answer yet (check `rao doctor` or the service status)\n");
    }
    return 0;
  }
  // server role: system-level service on the server's data/config
  const platform = process.platform;
  const dataDir = opts.dataDir ?? opts.home ?? defaultServerDataDir(platform);
  const configPath = opts.config ?? defaultServerConfigPath(platform);
  if (!opts.dryRun) {
    try {
      const fs = await import("node:fs");
      fs.mkdirSync(dirname(configPath), { recursive: true });
      if (!fs.existsSync(configPath)) {
        fs.writeFileSync(configPath, `${JSON.stringify(defaultServerConfig(), null, 2)}\n`, { mode: 0o644 });
      }
      parseServerConfig(JSON.parse(fs.readFileSync(configPath, "utf8")), configPath);
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      process.stderr.write(`[rao] cannot prepare ${configPath}: ${String((err as Error)?.message ?? err)}\n`);
      return 1;
    }
  }
  const report = await installService({
    role: "server", platform, stateDir, dataDir, serverConfig: configPath,
    user: opts.account ?? "rao", account: opts.account,
    at: opts.at === "logon" ? "logon" : "startup",
    dryRun: opts.dryRun === true,
    isRoot: typeof process.getuid === "function" && process.getuid() === 0,
  });
  printServiceReport(report, opts.dryRun === true);
  return report.ok ? 0 : 1;
}

async function cmdServiceUninstall(opts: { role?: string; dataDir?: string; home?: string; dryRun?: boolean; taskName?: string }): Promise<number> {
  const role: ServiceRole = opts.role === "server" ? "server" : "node";
  if (opts.home && role === "node") process.env.RAO_STATE_DIR = resolve(opts.home);
  const user = process.env.USER ?? process.env.USERNAME ?? "";
  // a managed core is drained through its own API first: ending a scheduled
  // task kills the launcher, not cleanly the node process it started
  if (role === "node" && !opts.dryRun) {
    const core = await findCore();
    if (core) await stopCore(core);
  }
  const report = await uninstallService({
    role, platform: process.platform, stateDir: opts.home ?? statePaths().root,
    dataDir: opts.dataDir, cliPath: selfCliEntry(), user, dryRun: opts.dryRun === true,
    isRoot: typeof process.getuid === "function" && process.getuid() === 0,
    ...(opts.taskName ? { taskName: opts.taskName } : {}),
  });
  printServiceReport(report, opts.dryRun === true);
  if (role === "node" && !opts.dryRun) {
    try {
      const cfg = await loadConfig();
      cfg.core.managedBy = "none";
      await saveConfig(cfg);
    } catch { /* config unreadable: nothing to flip */ }
  }
  return report.ok ? 0 : 1;
}

async function cmdServerRun(opts: { config?: string; dataDir?: string; home?: string; port?: number }): Promise<number> {
  const dataDir = serverDataDir(opts);
  const paths = serverPaths(dataDir);
  const configPath = opts.config ?? paths.config;
  let cfg;
  try {
    cfg = await loadServerConfig(configPath);
  } catch (err) {
    process.stderr.write(`rao server: ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  const server = new RegistryServer({ dataDir, config: cfg, port: opts.port });
  try {
    await server.start();
  } catch (err) {
    process.stderr.write(`rao server: cannot listen — ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  process.stdout.write(
    `rao server ${RAO_VERSION} listening on ${server.config.link.bind.split(":").slice(0, -1).join(":") || "0.0.0.0"}:${server.port}\n` +
    `  fingerprint: ${server.fingerprint}\n` +
    `  data dir:    ${dataDir}\n` +
    `  public:      ${server.publicAddress()}\n` +
    (opts.port !== undefined ? "" : ""));
  await new Promise<void>((resolve) => {
    const stop = (): void => { server.stop(); resolve(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

async function cmdServerInit(opts: {
  dataDir?: string; config?: string; adminNode?: string; publicHost?: string;
  nonInteractive?: boolean;
}): Promise<number> {
  const dataDir = serverDataDir(opts);
  const configPath = opts.config ?? serverPaths(dataDir).config;
  let cfg;
  try {
    cfg = await loadServerConfig(configPath);
  } catch (err) {
    process.stderr.write(`rao server: ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  const publicAddress = opts.publicHost ?? cfg.link.publicAddress ?? "127.0.0.1:9700";
  if (!/^[^\s:]+:\d{1,5}$/.test(publicAddress)) {
    process.stderr.write(`rao server: invalid --public-host "${publicAddress}" (expected host:port)\n`);
    return 1;
  }
  // the address nodes will dial is part of the server's own config: bundles
  // minted later by `rao server bundle` use it, not 127.0.0.1
  if (cfg.link.publicAddress !== publicAddress) {
    cfg.link.publicAddress = publicAddress;
    await writeFileAtomic(configPath, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o644 });
  }
  const adminNode = opts.adminNode ?? `admin-${hostname().toLowerCase().replace(/[^a-z0-9._-]/g, "-")}`.slice(0, 64);
  if (!NODE_ID_PATTERN.test(adminNode)) {
    process.stderr.write(`rao server: invalid --admin-node "${adminNode}"\n`);
    return 1;
  }
  let res;
  try {
    res = await initServerData(dataDir, { publicAddress, adminNodeId: adminNode });
  } catch (err) {
    process.stderr.write(`rao server: ${String((err as Error)?.message ?? err)}\n`);
    return 1;
  }
  if (opts.nonInteractive) {
    process.stdout.write(`${JSON.stringify({
      dataDir: res.dataDir,
      fingerprint: res.fingerprint,
      publicKey: res.publicKey,
      publicAddress,
      adminNodeId: res.adminNodeId,
      adminBundle: res.adminBundle,
      adminBundleExp: res.adminBundleExp,
      createdAdminBundle: res.createdAdminBundle,
    })}\n`);
    return 0;
  }
  process.stdout.write(
    `rao server initialized\n` +
    `  data dir:    ${res.dataDir}\n` +
    `  fingerprint: ${res.fingerprint}\n` +
    `  public key:  ${res.publicKey}\n` +
    `  public addr: ${publicAddress}\n`);
  if (res.adminBundle) {
    process.stdout.write(
      `首个 admin bundle（只显示这一次，nodeId=${res.adminNodeId}，` +
      `有效期至 ${new Date((res.adminBundleExp ?? 0) * 1000).toISOString()}）：\n` +
      `  ${res.adminBundle}\n` +
      `在其机器上执行: rao join '<bundle>'\n`);
  } else {
    process.stdout.write("已有 admin 节点，未签发新的 admin bundle\n");
  }
  return 0;
}

/** one admin frame over the loopback local-admin connection (§14.2) */
function serverAdminCall(
  opts: { dataDir?: string; config?: string; home?: string },
  op: string,
  params: Record<string, unknown> = {},
): Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }> {
  const dataDir = serverDataDir(opts);
  const paths = serverPaths(dataDir);
  let token = "";
  try {
    token = readFileSync(paths.adminToken, "utf8").trim();
  } catch { /* reported below */ }
  if (!token) {
    return Promise.resolve({
      ok: false, error: { code: "AUTH_REQUIRED", message: `no local-admin token at ${paths.adminToken}; run \`rao server init\` first` },
    });
  }
  let port = 9700;
  try {
    const configPath = opts.config ?? paths.config;
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as { link?: { bind?: string } };
    const bind = raw?.link?.bind ?? "";
    const m = /:(\d{1,5})$/.exec(bind);
    if (m) port = Number(m[1]);
  } catch { /* default */ }
  const adminReqId = randomUUID();
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    let done = false;
    const finish = (r: { ok: boolean; data?: unknown; error?: { code?: string; message?: string } }): void => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      try { sock.destroy(); } catch { /* gone */ }
      resolve(r);
    };
    const guard = setTimeout(() => finish({
      ok: false, error: { code: "RPC_TIMEOUT", message: `rao server is not answering on 127.0.0.1:${port}` },
    }), 5000);
    rl.on("line", (raw) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
      if (msg.type === "admin-reply" && msg.adminReqId === adminReqId) {
        finish(msg.ok
          ? { ok: true, data: msg.data }
          : { ok: false, error: (msg.error ?? {}) as { code?: string; message?: string } });
      } else if (msg.type === "error") {
        finish({ ok: false, error: { code: String(msg.code ?? ""), message: String(msg.message ?? "") } });
      }
    });
    sock.on("error", () => finish({
      ok: false, error: { code: "TRANSPORT_LOST", message: `rao server is not answering on 127.0.0.1:${port}` },
    }));
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ cmd: "local-admin", token })}\n`);
      sock.write(`${JSON.stringify({ cmd: "admin", op, params, adminReqId })}\n`);
    });
  });
}

async function cmdServerStatus(opts: { dataDir?: string; config?: string; home?: string }): Promise<number> {
  const r = await serverAdminCall(opts, "overview");
  if (!r.ok || !r.data) {
    process.stderr.write(`[rao] ${r.error?.message ?? "server status failed"}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(r.data, null, 2)}\n`);
  return 0;
}

async function cmdServerNodes(opts: { dataDir?: string; config?: string; home?: string }): Promise<number> {
  const r = await serverAdminCall(opts, "nodes.list");
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error?.message ?? "server nodes failed"}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(r.data, null, 2)}\n`);
  return 0;
}

async function cmdServerBundle(opts: {
  dataDir?: string; config?: string; node: string; roles: string; ttlSec?: number;
}): Promise<number> {
  const roles = opts.roles.split(",").map((s) => s.trim()).filter(Boolean);
  for (const role of roles) {
    if (!(ROLES as readonly string[]).includes(role)) {
      process.stderr.write(`[rao] invalid role "${role}" (allowed: ${ROLES.join(", ")})\n`);
      return 1;
    }
  }
  const r = await serverAdminCall(opts, "bundles.create", {
    nodeId: opts.node, roles, ...(opts.ttlSec ? { ttlSec: opts.ttlSec } : {}),
  });
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error?.message ?? "bundle creation failed"}\n`);
    return 1;
  }
  const data = r.data as { bundle: string; nodeId: string; roles: string[]; exp: number };
  if (opts.ttlSec === undefined) {
    // machine-readable by default: the bundle alone on the first line
  }
  process.stdout.write(`${data.bundle}\n`);
  process.stderr.write(
    `node ${data.nodeId} roles=[${data.roles.join(",")}] expires ${new Date(data.exp * 1000).toISOString()} ` +
    "(shown once; the server keeps only its hash)\n");
  return 0;
}

async function cmdServerRevoke(opts: { dataDir?: string; config?: string; home?: string }, nodeId: string): Promise<number> {
  const r = await serverAdminCall(opts, "nodes.revoke", { nodeId });
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error?.message ?? "revoke failed"}\n`);
    return 1;
  }
  process.stdout.write(
    `revoked node ${nodeId}: its link was closed and it can no longer register; ` +
    `re-enroll it with a fresh bundle\n`);
  return 0;
}

async function cmdServerAdminReset(
  opts: { dataDir?: string; config?: string; home?: string }, nodeId: string,
): Promise<number> {
  // revoke the old identity (if it is known), then mint a new admin bundle
  await serverAdminCall(opts, "nodes.revoke", { nodeId });
  const r = await serverAdminCall(opts, "bundles.create", { nodeId, roles: ["admin"] });
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error?.message ?? "admin-reset failed"}\n`);
    return 1;
  }
  const data = r.data as { bundle: string; exp: number };
  process.stdout.write(`${data.bundle}\n`);
  process.stderr.write(
    `new admin bundle for ${nodeId} (expires ${new Date(data.exp * 1000).toISOString()}); ` +
    `run rao join on that machine\n`);
  return 0;
}

async function cmdServerAudit(opts: { dataDir?: string; config?: string; home?: string }, n: number): Promise<number> {
  const r = await serverAdminCall(opts, "audit.tail", { n });
  if (!r.ok) {
    process.stderr.write(`[rao] ${r.error?.message ?? "audit tail failed"}\n`);
    return 1;
  }
  const data = r.data as { lines?: unknown[] };
  process.stdout.write(`${JSON.stringify(data.lines ?? [], null, 2)}\n`);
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

  let workspace: string | undefined;
  try {
    const res = await apiFetch(core, "/api/devices");
    const body = await res.json() as { data?: { devices?: Array<Record<string, unknown>> } };
    const d = body.data?.devices?.find((x) => x.id === device);
    // a v2 node advertises an absolute default workspace; a stale/foreign
    // value like "~/work" must not fail the goal schema — omit it and let
    // the executor fall back to its own default instead
    if (typeof d?.workspace === "string" && d.workspace && isAbsPath(d.workspace)) workspace = d.workspace;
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
 * mcp (stdio bridge to the core, DESIGN-V2 §9.2)
 * ------------------------------------------------------------------ */
async function cmdMcp(): Promise<number> {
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
    .description("Remote Agent Orchestrator — local agents control semi-autonomous agents on remote nodes")
    .version(`rao ${RAO_VERSION}`);

  program
    .command("setup")
    .description("检测 Agent 并注入 MCP+Skill")
    .option("--agents <list>", "逗号分隔: zcode,claude（默认自动）")
    .option("--yes", "免确认", false)
    .action(async (opts: { agents?: string; yes: boolean }) => {
      process.exitCode = await cmdSetup(opts.agents ?? "", opts.yes);
    });

  program
    .command("doctor")
    .description("诊断：Agent / core / 节点链路")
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
    .command("join")
    .description("用 join bundle 接入 server（生成/写入节点身份、server pin 与地址）")
    .argument("<bundle>", "rao-join://... 文本")
    .option("--yes", "免确认写入", false)
    .action(async (bundle: string, opts: { yes: boolean }) => {
      process.exitCode = await cmdJoin(bundle, opts.yes);
    });

  program
    .command("run")
    .description("一条命令在远端节点上执行并等到终态（经 core）")
    .requiredOption("--device <id>", "目标节点 nodeId")
    .option("--timeout-ms <n>", "整目标超时", parseNum, 300000)
    .argument("<command>", "要在远端执行的 shell 命令")
    .action(async (command: string, opts: { device: string; timeoutMs: number }) => {
      process.exitCode = await cmdRun(opts.device, command, opts.timeoutMs);
    });

  program
    .command("core")
    .description("启动 rao core：每台机器一个的常驻进程（本地 API、MCP、节点链路、goal 与回执）")
    .option("--quiet", "除错误外不输出（服务管理器托管时用）", false)
    .option("--home <dir>", "状态目录（覆盖 ~/.rao 与 RAO_STATE_DIR）")
    .action(async (opts: { quiet: boolean; home?: string }) => {
      if (opts.home) process.env.RAO_STATE_DIR = resolve(opts.home);
      process.exitCode = await runCore({ quiet: opts.quiet });
    });

  program
    .command("start")
    .description("后台启动 rao core 并等它就绪（--role server 时启动 server 服务）")
    .option("--role <role>", "node | server", "node")
    .action(async (opts: { role: string }) => {
      process.exitCode = await cmdStart(opts);
    });

  program
    .command("stop")
    .description("停止 rao core（drain：等进行中的 goal 结束，超时后取消并回收）；--role server 停止 server 服务")
    .option("--role <role>", "node | server", "node")
    .action(async (opts: { role: string }) => {
      process.exitCode = await cmdStop(opts);
    });

  program
    .command("restart")
    .description("重启 rao core（drain 旧进程，再以当前 CLI 的版本启动）；--role server 重启 server 服务")
    .option("--role <role>", "node | server", "node")
    .action(async (opts: { role: string }) => {
      process.exitCode = await cmdRestart(opts);
    });

  program
    .command("status")
    .description("显示 rao core 的运行状态；--role server 显示 server 服务状态")
    .option("--role <role>", "node | server", "node")
    .action(async (opts: { role: string }) => {
      process.exitCode = await cmdStatus(opts);
    });

  const svc = program
    .command("service")
    .description("常驻服务：安装/卸载 systemd 用户单元、launchd plist 或任务计划（DESIGN-V2 §13）");
  svc
    .command("install")
    .description("安装并启动服务；节点角色同时写入工具环境快照并设 managedBy=service")
    .option("--role <role>", "node | server", "node")
    .option("--at <when>", "logon | startup（Windows 任务触发器）")
    .option("--account <name>", "运行账户（server：系统用户 / Windows 任务账户）")
    .option("--data-dir <dir>", "server 数据目录")
    .option("--config <path>", "server.json 路径")
    .option("--home <dir>", "节点状态目录（默认 ~/.rao）")
    .option("--task-name <name>", "Windows 任务计划名（默认 rao-core / rao-server）")
    .option("--dry-run", "只打印生成的文件与要执行的命令，不改动系统", false)
    .action(async (opts) => {
      process.exitCode = await cmdServiceInstall(opts);
    });
  svc
    .command("uninstall")
    .description("停止并移除服务（数据目录保留）")
    .option("--role <role>", "node | server", "node")
    .option("--data-dir <dir>", "server 数据目录")
    .option("--home <dir>", "节点状态目录")
    .option("--task-name <name>", "Windows 任务计划名")
    .option("--dry-run", "只打印将执行的动作", false)
    .action(async (opts) => {
      process.exitCode = await cmdServiceUninstall(opts);
    });

  program
    .command("ui")
    .description("打开本地 UI（http://127.0.0.1:<port>/#token=…，fragment 不进 HTTP 请求与日志）")
    .option("--no-open", "只打印地址，不启动浏览器", false)
    .action(async (opts: { open?: boolean; noOpen?: boolean }) => {
      process.exitCode = await cmdUi(opts.noOpen === true || opts.open === false);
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
    .command("migrate")
    .description("v1.1.x → v2.0.0 状态迁移（幂等）：节点身份、server 密钥与节点登记、终态记录")
    .option("--runs <dir>", "导入 v1 runs 目录里的终态 goal 记录")
    .option("--devices <file>", "列出并被丢弃的 SSH 设备清单（默认 ./config/devices.json，只读）")
    .action(async (opts: { runs?: string; devices?: string }) => {
      try {
        const report = await migrateState({ runsDir: opts.runs, devicesJson: opts.devices });
        process.stdout.write(formatMigrateReport(report));
        process.exitCode = 0;
      } catch (err) {
        process.stderr.write(`[rao] migrate failed: ${String((err as Error)?.message ?? err)}\n`);
        process.exitCode = 1;
      }
    });

  program
    .command("mcp")
    .description("MCP stdio 桥：把 stdio 转发到本机 core 的 MCP 端点（127.0.0.1:9731/mcp）；桥内不构造编排器")
    .option("--stdio", "显式使用 stdio（默认）", false)
    .action(async () => {
      process.exitCode = await cmdMcp();
    });

  /* -- server (standalone; `rao registry` is the v1.1 alias) --------------- */
  const serverCmd = program
    .command("server")
    .description("独立 server：节点接入 / 路由 / 管理（rao server init|status|nodes|bundle|revoke|admin-reset|audit）");
  const srvDirOpt = (c: Command): Command =>
    c.option("--data-dir <dir>", "server 数据目录（默认 ~/.rao/server）")
      .option("--config <path>", "server.json 路径（默认 <data-dir>/server.json）")
      .option("--home <dir>", "同 --data-dir（服务单元里的 --home）");
  serverCmd
    .option("--data-dir <dir>", "server 数据目录（默认 ~/.rao/server）")
    .option("--config <path>", "server.json 路径（默认 <data-dir>/server.json）")
    .option("--home <dir>", "同 --data-dir（服务单元里的 --home）")
    .option("--port <n>", "覆盖监听端口", parseNum)
    .action(async (opts: { dataDir?: string; config?: string; home?: string; port?: number }) => {
      process.exitCode = await cmdServerRun(opts);
    });
  // commander gives an option defined on the parent priority over the same
  // option on a subcommand, so the shared --data-dir/--config land in
  // parent.opts(); merge them under the subcommand's own options.
  const srvOpts = (opts: Record<string, unknown>, cmd: Command): Record<string, unknown> =>
    ({ ...(cmd.parent?.opts() ?? {}), ...opts });
  srvDirOpt(serverCmd.command("init").description("初始化 server 数据目录：密钥、本机管理令牌、首张 admin bundle"))
    .option("--admin-node <id>", "管理员机器的 nodeId")
    .option("--public-host <host:port>", "节点拨入的地址（写进 bundle 的 srv）")
    .option("--non-interactive", "只输出一个 JSON 对象", false)
    .action(async (opts, cmd: Command) => {
      process.exitCode = await cmdServerInit(srvOpts(opts, cmd) as never);
    });
  srvDirOpt(serverCmd.command("status").description("server 概览（JSON）"))
    .action(async (opts, cmd: Command) => {
      process.exitCode = await cmdServerStatus(srvOpts(opts, cmd) as never);
    });
  srvDirOpt(serverCmd.command("nodes").description("节点目录（JSON）"))
    .action(async (opts, cmd: Command) => {
      process.exitCode = await cmdServerNodes(srvOpts(opts, cmd) as never);
    });
  srvDirOpt(serverCmd.command("bundle").description("签发 join bundle（只显示一次）"))
    .requiredOption("--node <id>", "目标 nodeId")
    .option("--roles <list>", "逗号分隔：execute,initiate,admin（默认 execute）", "execute")
    .option("--ttl-sec <n>", "有效期秒数（默认 24 小时）", parseNum)
    .action(async (opts, cmd: Command) => {
      process.exitCode = await cmdServerBundle(srvOpts(opts, cmd) as never);
    });
  srvDirOpt(serverCmd.command("revoke").description("撤销节点：断链并拒绝其后续注册"))
    .argument("<nodeId>")
    .action(async (nodeId: string, opts, cmd: Command) => {
      process.exitCode = await cmdServerRevoke(srvOpts(opts, cmd) as never, nodeId);
    });
  srvDirOpt(serverCmd.command("admin-reset").description("吊销管理员节点并重新签发 admin bundle"))
    .argument("<nodeId>")
    .action(async (nodeId: string, opts, cmd: Command) => {
      process.exitCode = await cmdServerAdminReset(srvOpts(opts, cmd) as never, nodeId);
    });
  srvDirOpt(serverCmd.command("audit").description("最近的审计记录（JSON）"))
    .option("--n <n>", "条数", parseNum, 50)
    .action(async (opts: { n: number; dataDir?: string; config?: string }, cmd: Command) => {
      const merged = srvOpts(opts, cmd) as typeof opts;
      process.exitCode = await cmdServerAudit(merged, merged.n);
    });
  // v1.1 name kept as an alias for running the server in the foreground
  program
    .command("registry")
    .description("rao server 的旧名（等价于 rao server）")
    .option("--port <n>", "节点链接监听端口", parseNum)
    .option("--data-dir <dir>", "server 数据目录（默认 ~/.rao/server）")
    .option("--config <path>", "server.json 路径")
    .option("--home <dir>", "同 --data-dir")
    .action(async (opts: { port?: number; dataDir?: string; config?: string; home?: string }) => {
      process.exitCode = await cmdServerRun(opts);
    });

  await program.parseAsync(argv, { from: "user" });
  return typeof process.exitCode === "number" ? process.exitCode : 0;
}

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
