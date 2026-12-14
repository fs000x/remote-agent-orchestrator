/**
 * How a process that is not the core finds it: the CLI and the stdio bridge.
 *
 * core/runtime.json names the ports of the instance that wrote it; when it
 * is missing or stale, the configured port is tried. Either way the core's
 * own answer decides — never the file alone (DESIGN-V2 §5.3).
 *
 * The version handshake (§15.4): a CLI whose major version differs from the
 * core's, or that is newer than the core, refuses write operations and says
 * `rao restart`; reads go through with a warning.
 */
import { spawn } from "node:child_process";
import { RAO_VERSION } from "../version.js";
import { loadConfig } from "./config.js";
import { loadCredentials } from "./credentials.js";
import { fetchHealth, readRuntime } from "./instance.js";
import { statePaths } from "./paths.js";

export interface CoreInfo {
  local: number;
  mcp: number;
  instanceId: string;
  version: string;
  pid?: number;
  draining: boolean;
  startedAt?: number;
  link?: Record<string, unknown> | null;
}

/** the running core of this machine's state directory, or null */
export async function findCore(): Promise<CoreInfo | null> {
  const ports: number[] = [];
  try {
    const record = await readRuntime();
    if (record) ports.push(record.ports.local);
  } catch { /* no record */ }
  try {
    const cfg = await loadConfig();
    // 0 is "any free port" (tests): only runtime.json can name it then
    if (cfg.core.localPort && !ports.includes(cfg.core.localPort)) ports.push(cfg.core.localPort);
  } catch { /* unreadable config: the core would refuse to start too */ }
  for (const port of ports) {
    const h = await fetchHealth(port);
    if (h && typeof h.ports?.mcp === "number") {
      return {
        local: port,
        mcp: h.ports.mcp,
        instanceId: h.instanceId,
        version: h.version ?? "0.0.0",
        pid: h.pid,
        draining: h.draining === true,
        link: (h.link ?? null) as Record<string, unknown> | null,
      };
    }
  }
  return null;
}

/** wait for a core to answer — after `rao start`, or an auto-started one */
export async function waitCore(timeoutMs: number): Promise<CoreInfo | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const core = await findCore();
    if (core) return core;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

export type Handshake = { ok: true } | { ok: false; reason: string; advice: string };

function semver(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * CLI ↔ core version agreement. The two are installed from the same package
 * and upgraded together; a mismatch means one of them is stale:
 *   - a different major is a different wire between them;
 *   - a CLI newer than the core knows operations the core lacks.
 * Reads are answered either way (with a warning), writes are refused.
 */
export function handshake(coreVersion: string, cliVersion: string = RAO_VERSION): Handshake {
  const core = semver(coreVersion);
  const cli = semver(cliVersion);
  if (!core || !cli) {
    return {
      ok: false,
      reason: `cannot compare versions (core ${coreVersion}, CLI ${cliVersion})`,
      advice: "run `rao restart`",
    };
  }
  const cmp = (a: number, b: number): number => Math.sign(a - b);
  const order = cmp(cli[0], core[0]) || cmp(cli[1], core[1]) || cmp(cli[2], core[2]);
  if (cli[0] !== core[0]) {
    return {
      ok: false,
      reason: `this CLI is ${cliVersion} but the running core is ${coreVersion} (different major version)`,
      advice: "run `rao restart` so the core runs the version this CLI is",
    };
  }
  if (order > 0) {
    return {
      ok: false,
      reason: `this CLI (${cliVersion}) is newer than the running core (${coreVersion})`,
      advice: "run `rao restart` so the core runs the version this CLI is",
    };
  }
  return { ok: true };
}

/** the loopback base of the local API */
export function localApiUrl(core: Pick<CoreInfo, "local">): string {
  return `http://127.0.0.1:${core.local}`;
}

/** where the local UI is served (the API port) */
export function uiUrl(core: Pick<CoreInfo, "local">): string {
  return `http://127.0.0.1:${core.local}/`;
}

export function stateRoot(): string {
  return statePaths().root;
}

/* ------------------------------------------------------------------ *
 * auto-start (DESIGN-V2 §13.6)
 * ------------------------------------------------------------------ */

export interface EnsureResult {
  core: CoreInfo | null;
  /** why there is no core, when there is none */
  error?: string;
}

/**
 * The core for a command that needs one: found, or auto-started.
 *
 * `rao mcp --stdio`, `rao run` and `rao ui` find no core and start one
 * themselves (inheriting RAO_STATE_DIR and this environment), waiting at
 * most 10 s. A machine whose core is managed by a service never gets a
 * second one this way: the service manager owns the node identity there.
 */
export async function ensureCore(opts: {
  /** dist/cli.js of the CLI that is running */
  cliEntry: string;
  timeoutMs?: number;
}): Promise<EnsureResult> {
  const running = await findCore();
  if (running) return { core: running };
  let cfg;
  try {
    cfg = await loadConfig();
  } catch (err) {
    return { core: null, error: String((err as Error)?.message ?? err) };
  }
  if (cfg.core.managedBy === "service") {
    return {
      core: null,
      error: "rao core is managed by the system service on this machine (core.managedBy=service); " +
        "start it through the service manager",
    };
  }
  if (!cfg.core.autoStart) {
    return { core: null, error: "rao core is not running (core.autoStart is false); start it with `rao start`" };
  }
  const child = spawn(process.execPath, [opts.cliEntry, "core", "--quiet"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...process.env },
  });
  child.on("error", () => { /* waitCore reports the failure */ });
  child.unref();
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const core = await waitCore(timeoutMs);
  if (core) return { core };
  return {
    core: null,
    error: `auto-started rao core did not come up within ${Math.round(timeoutMs / 1000)} s; see ${statePaths().log}`,
  };
}

/** POST /api/admin/drain and wait until the core stops answering.
 *  Only the token is needed: whoever can read credentials.json can stop
 *  the core, and `rao restart` must work across a version mismatch. */
export async function stopCore(core: CoreInfo): Promise<{ ok: boolean; error?: string }> {
  const token = loadCredentials().apiToken;
  let timeoutSec = 60;
  try {
    timeoutSec = (await loadConfig()).core.drainTimeoutSec;
  } catch { /* default */ }
  try {
    const res = await fetch(`${localApiUrl(core)}/api/admin/drain`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return { ok: false, error: `drain refused (${res.status}): ${body?.error?.message ?? ""}` };
    }
  } catch (err) {
    // it may have stopped between findCore() and here
    if (!(await findCore())) return { ok: true };
    return { ok: false, error: `cannot reach the core to stop it: ${String((err as Error)?.message ?? err)}` };
  }
  // drainTimeoutSec, then the cancel/reclaim settle, then the exit itself
  const deadline = Date.now() + timeoutSec * 1000 + 25_000;
  while (Date.now() < deadline) {
    if (!(await findCore())) return { ok: true };
    await new Promise((r) => setTimeout(r, 200));
  }
  return { ok: false, error: `core did not stop within ${timeoutSec + 25} s` };
}
