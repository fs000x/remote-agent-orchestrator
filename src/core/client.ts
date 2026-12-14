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
import { RAO_VERSION } from "../version.js";
import { loadConfig } from "./config.js";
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
