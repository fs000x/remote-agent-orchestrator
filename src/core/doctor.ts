/**
 * `rao doctor` (DESIGN-V2 §13.7): read-only health checks, platform aware.
 * Returns structured checks so the command (and tests) can print/assert them.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { findCore, handshake, type CoreInfo } from "./client.js";
import { loadConfig } from "./config.js";
import { loadCredentials } from "./credentials.js";
import { loadEnvSnapshot } from "./env.js";
import { FileError } from "./jsonfile.js";
import { statePaths } from "./paths.js";
import { fetchHealth } from "./instance.js";
import { execFileFn, type ExecFn } from "../service/installers.js";

export type CheckLevel = "ok" | "warn" | "fail";

export interface DoctorCheck {
  name: string;
  level: CheckLevel;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  failed: number;
  warned: number;
}

export interface DoctorDeps {
  platform?: NodeJS.Platform;
  root?: string;
  home?: string;
  cwd?: string;
  exec?: ExecFn;
  findCore?: () => Promise<CoreInfo | null>;
  fetchHealth?: (port: number) => Promise<unknown>;
  now?: () => number;
}

const ROLE_V1_FILES = [
  "node-key.json", "registry-noise.json", "nodes-noise.json", "master-token", "nodes.json", "daemon.json",
];

/** is a Protected/dba workspace list pointing into macOS protected folders? */
export function mentionsProtectedDir(allow: string[], home: string): string | null {
  const protectedDirs = ["desktop", "documents", "downloads"];
  const slash = (s: string): string => s.split("\\").join("/").replace(/\/+$/, "");
  const homeS = slash(home);
  for (const p of allow) {
    const pS = slash(p);
    for (const d of protectedDirs) {
      const dir = `${homeS}/${d}`.toLowerCase();
      const lower = pS.toLowerCase();
      if (lower === dir || lower.startsWith(`${dir}/`)) return p;
    }
  }
  return null;
}

/** does a Windows proxy configuration bypass loopback? */
export function proxyBypassesLoopback(
  env: Record<string, string | undefined>,
  proxyOverride?: string,
): { proxy: boolean; bypass: boolean } {
  const proxy = Boolean(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy);
  if (!proxy) return { proxy: false, bypass: true };
  const bypassRaw = env.NO_PROXY ?? env.no_proxy ?? proxyOverride ?? "";
  const tokens = bypassRaw.split(/[;,]/).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const ok = tokens.some((t) => t === "127.0.0.1" || t === "localhost" || t === "[::1]" || t === "<local>" || t === "::1");
  return { proxy: true, bypass: ok };
}

/** check an `icacls` listing for broad local-user grants on a server data dir */
export function aclTooOpen(icaclsOut: string): boolean {
  for (const line of icaclsOut.split(/\r?\n/)) {
    if (!/Users\b|Everyone\b|Authenticated Users\b/i.test(line)) continue;
    // a grant like (F), (M), (RX), (R) to Users/Everyone is too open
    if (/\(([^)]*\b(F|M|RX|R|W)\b[^)]*)\)/i.test(line)) return true;
  }
  return false;
}

function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const done = (v: boolean): void => { try { sock.destroy(); } catch { /* gone */ } resolve(v); };
    sock.setTimeout(400, () => done(false));
    sock.on("connect", () => done(true));
    sock.on("error", () => done(false));
  });
}

export async function runDoctorReport(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const root = deps.root ?? statePaths().root;
  const paths = statePaths(root);
  const exec = deps.exec ?? execFileFn;
  const checks: DoctorCheck[] = [];
  const add = (name: string, level: CheckLevel, detail: string, hint?: string): void => {
    checks.push({ name, level, detail, ...(hint ? { hint } : {}) });
  };

  /* -- config -- */
  let cfg: Awaited<ReturnType<typeof loadConfig>> | null = null;
  if (!existsSync(paths.config)) {
    add("config", "warn", `${paths.config} does not exist yet (defaults are used)`, "run `rao start` once or `rao join`");
  } else {
    try {
      cfg = await loadConfig(paths.config);
      add("config", "ok", `${paths.config} parses and validates`);
      const allow = cfg.executor.workspace.allow;
      if (cfg.node.roles.includes("execute") && allow.length === 0) {
        add("executor policy", "warn", "execute role with an empty workspace.allow: every goal will be rejected (WORKSPACE_DENIED)",
          `set executor.workspace.allow in ${paths.config}`);
      }
      if (!cfg.node.roles.includes("execute")) {
        // no executor policy checks
      }
    } catch (err) {
      const fe = err instanceof FileError ? err : null;
      add("config", "fail", fe ? fe.message : String((err as Error)?.message ?? err));
    }
  }

  /* -- credentials file mode -- */
  if (existsSync(paths.credentials)) {
    // file mode bits are a POSIX-host property; on Windows the profile ACL is
    if (process.platform !== "win32" && platform !== "win32") {
      try {
        const mode = statSync(paths.credentials).mode & 0o777;
        if (mode & 0o077) add("credentials permissions", "fail", `${paths.credentials} is mode ${mode.toString(8)} (group/other can read it)`, `chmod 600 ${paths.credentials}`);
        else add("credentials permissions", "ok", `${paths.credentials} is 0600`);
      } catch (err) {
        add("credentials permissions", "warn", `cannot stat ${paths.credentials}: ${String(err)}`);
      }
    } else {
      add("credentials permissions", "ok", "inside the user profile (Windows ACL inherited)");
    }
    try { loadCredentials(paths.credentials); } catch (err) {
      add("credentials file", "fail", String((err as Error)?.message ?? err));
    }
  } else {
    add("credentials file", "warn", `${paths.credentials} does not exist yet (created on first start)`);
  }

  /* -- v1 leftovers -- */
  const leftovers = ROLE_V1_FILES.filter((f) => existsSync(join(root, f)));
  if (leftovers.length) {
    add("v1 state", "warn", `v1 files present: ${leftovers.join(", ")}`, "run `rao migrate`");
  } else {
    add("v1 state", "ok", "no v1 state left to migrate");
  }
  if (existsSync(join(deps.cwd ?? process.cwd(), "config", "devices.json"))) {
    add("devices.json", "warn", "config/devices.json exists (v1 SSH device list with plaintext passwords)",
      "it has no use in v2; delete it after reading its device list");
  }

  /* -- core / link -- */
  const core = await (deps.findCore ?? findCore)();
  if (!core) {
    add("core", "fail", "rao core is not running", "run `rao start` (or `rao service install` / `rao status`)");
  } else {
    add("core", "ok", `rao core ${core.version} running (pid ${core.pid ?? "?"}) on 127.0.0.1:${core.local}`);
    const hs = handshake(core.version);
    if (!hs.ok) add("version handshake", "fail", hs.reason, hs.advice);
    else add("version handshake", "ok", "CLI and core versions agree");
    if (core.draining) add("draining", "warn", "core is draining (stopping)");
    if (cfg?.server.url) {
      const link = core.link as { state?: string; lastError?: string } | null | undefined;
      if (link && link.state !== "live") {
        add("link", "warn", `link state=${link.state}${link.lastError ? ` (${link.lastError})` : ""}`,
          "the server may be down or unreachable; nodes retry automatically");
      } else if (link) {
        add("link", "ok", `node link live to ${cfg.server.url}`);
      }
    } else {
      add("link", "ok", "not joined to a server (local-only node)");
    }
  }

  /* -- port conflicts (only interesting when the core is not holding them) -- */
  if (!core && cfg) {
    for (const [name, port] of [["local API", cfg.core.localPort], ["MCP", cfg.core.mcpPort]] as const) {
      if (!port) continue;
      const taken = await portAnswers(port);
      if (!taken) continue;
      const health = await (deps.fetchHealth ?? fetchHealth)(port);
      if (health) add(`port ${port}`, "ok", `${name} port is served by another rao core instance`);
      else add(`port ${port}`, "warn", `${name} port 127.0.0.1:${port} is held by another program`, "stop it or change core.localPort / core.mcpPort");
    }
  }

  /* -- tool environment snapshot -- */
  try {
    const snap = await loadEnvSnapshot(paths.env);
    if (!snap) {
      add("env snapshot", "warn", `${paths.env} is missing: services start without your shell PATH`,
        "run `rao env refresh`");
    } else if (snap.PATH !== process.env.PATH) {
      add("env snapshot", "warn", "current shell PATH differs from core/env.json", "run `rao env refresh`");
    } else {
      add("env snapshot", "ok", "PATH matches core/env.json");
    }
  } catch (err) {
    add("env snapshot", "warn", `unreadable: ${String((err as Error)?.message ?? err)}`, "run `rao env refresh`");
  }

  /* -- platform specifics -- */
  if (platform === "linux") {
    const unit = join(home, ".config", "systemd", "user", "rao-core.service");
    if (existsSync(unit)) add("systemd unit", "ok", `user unit installed (${unit})`);
    else add("systemd unit", "warn", "user unit not installed", "run `rao service install`");
    const user = deps.exec ? userInfo().username : (process.env.USER ?? userInfo().username);
    const linger = await exec("loginctl", ["show-user", user, "-p", "Linger"]);
    if (linger.code === 0) {
      if (/Linger=yes/.test(linger.out)) add("linger", "ok", `loginctl linger enabled for ${user}`);
      else add("linger", "warn", "loginctl linger is off: the service stops when you log out", `sudo loginctl enable-linger ${user}`);
    } else {
      add("linger", "warn", "loginctl not available; cannot check logout persistence");
    }
  } else if (platform === "darwin") {
    if (cfg) {
      const protectedPath = mentionsProtectedDir(cfg.executor.workspace.allow, home);
      if (protectedPath) {
        add("protected directory", "warn", `workspace allow-list contains ${protectedPath}: macOS may deny access under a LaunchDaemon`,
          "move the workspace out of Desktop/Documents/Downloads or use a LaunchAgent");
      }
    }
    if (core && cfg?.server.url) {
      const link = core.link as { lastError?: string } | null | undefined;
      if (link?.lastError && /EHOSTUNREACH|ENETUNREACH/.test(link.lastError)) {
        add("local network privacy", "warn", `link error looks like macOS Local Network Privacy: ${link.lastError}`,
          "launchd agents are not exempt (TN3179); use a LaunchDaemon or add the system allow-list entry");
      }
    }
    const agent = join(home, "Library", "LaunchAgents", "com.rao.core.plist");
    if (existsSync(agent)) {
      add("launchd", "warn", "installed as a LaunchAgent; if the server is on the same subnet macOS local network privacy can block it",
        "install as a LaunchDaemon (root) or configure the allow-list");
    }
  } else if (platform === "win32") {
    const proxy = proxyBypassesLoopback({
      HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY, http_proxy: process.env.http_proxy, https_proxy: process.env.https_proxy,
    });
    if (proxy.proxy && !proxy.bypass) {
      add("proxy", "warn", "a system proxy is set and its bypass list does not name 127.0.0.1/localhost",
        "add 127.0.0.1;localhost;<local> to the proxy bypass list");
    } else {
      add("proxy", "ok", proxy.proxy ? "proxy bypasses loopback" : "no proxy configured");
    }
    if (cfg) {
      const ranges = await exec("netsh", ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"]);
      if (ranges.code === 0) {
        const hit = [cfg.core.localPort, cfg.core.mcpPort].filter((p) => p > 0).find((p) => {
          for (const m of ranges.out.matchAll(/(\d+)\s+(\d+)\s*$/gm)) {
            const start = Number(m[1]);
            const end = Number(m[2]);
            if (p >= start && p <= end) return true;
          }
          return false;
        });
        if (hit) {
          add("excluded port range", "warn", `port ${hit} lies in a Windows excluded port range (Hyper-V/WSL2); binding reports EACCES`,
            "netsh interface ipv4 show excludedportrange protocol=tcp — change core.localPort/core.mcpPort or reserve the port");
        } else {
          add("excluded port range", "ok", "configured ports are not in an excluded range");
        }
      }
    }
    const taskXml = join(root, "service", "rao-core.xml");
    if (existsSync(taskXml)) {
      const xml = readFileSync(taskXml, "utf8");
      const issues: string[] = [];
      if (!/<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/.test(xml)) issues.push("ExecutionTimeLimit is not PT0S");
      if (/<DisallowStartIfOnBatteries>true/i.test(xml)) issues.push("DisallowStartIfOnBatteries is true");
      if (/<StopIfGoingOnBatteries>true/i.test(xml)) issues.push("StopIfGoingOnBatteries is true");
      if (issues.length) add("scheduled task", "warn", `task XML settings: ${issues.join("; ")}`, "re-run `rao service install`");
      else add("scheduled task", "ok", `task XML carries the required settings (${taskXml})`);
    }
    const serverDir = join(process.env.ProgramData ?? "C:/ProgramData", "rao");
    if (existsSync(serverDir)) {
      const acl = await exec("icacls", [serverDir]);
      if (acl.code === 0) {
        if (aclTooOpen(acl.out)) {
          add("server ACL", "warn", `${serverDir} grants broad access to local users`,
            "tighten with icacls (SYSTEM, Administrators and the service account only)");
        } else {
          add("server ACL", "ok", `${serverDir} ACL is restricted`);
        }
      }
    }
  }

  return {
    checks,
    failed: checks.filter((c) => c.level === "fail").length,
    warned: checks.filter((c) => c.level === "warn").length,
  };
}
