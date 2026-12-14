/**
 * The `rao core` process: one per machine (DESIGN-V2 §5.3, §15.4).
 *
 *   start    discovery → config → bind 9730 / 9731 → bring the node up →
 *            write runtime.json
 *   run      until `rao stop` (drain over the local API) or a signal
 *   stop     drain: refuse new work, let goals finish (≤ drainTimeoutSec),
 *            cancel the rest, release the link, remove runtime.json
 *
 * A core that is killed hard (kill -9, End Task, crash) skips all of that;
 * the next start recovers its goals from the records it left (§15.1).
 */
import { RAO_VERSION } from "../version.js";
import { loadConfig } from "./config.js";
import { LocalApi } from "./http.js";
import {
  heldByCore, LoopbackListener, PortConflict, readRuntime,
  removeRuntime, writeRuntime,
} from "./instance.js";
import { FileError } from "./jsonfile.js";
import { McpHttp } from "./mcp.js";
import { statePaths } from "./paths.js";
import { CoreService } from "./service.js";

export interface RunCoreOptions {
  /** print nothing but errors (a service manager owns the output) */
  quiet?: boolean;
  /** test seams */
  createService?: () => Promise<CoreService>;
}

export async function runCore(opts: RunCoreOptions = {}): Promise<number> {
  const out = (line: string): void => {
    if (!opts.quiet) process.stdout.write(`${line}\n`);
  };
  const fail = (msg: string): number => {
    process.stderr.write(`rao core: ${msg}\n`);
    return 1;
  };

  /* -- 1. discovery: is there a core already? ------------------------------ */
  const record = await readRuntime();
  if (record) {
    const health = await heldByCore(record.ports.local, 1000);
    if (health?.instanceId === record.instanceId) {
      out(alreadyRunning(health.pid ?? record.pid, record.ports.local, record.ports.mcp));
      return 0;
    }
    // another instanceId, or nothing answers: a stale record, carry on
  }

  /* -- 2. config and service: a file that cannot be read stops the core --- */
  let localPort: number;
  let mcpPort: number;
  let localPortWanted: number;
  let mcpPortWanted: number;
  let service: CoreService;
  try {
    const cfg = await loadConfig();
    localPortWanted = cfg.core.localPort;
    mcpPortWanted = cfg.core.mcpPort;
    service = await (opts.createService?.() ?? CoreService.create({}));
  } catch (err) {
    return fail(err instanceof FileError
      ? err.message
      : `cannot start — ${String((err as Error)?.message ?? err)}`);
  }

  /* -- 3. the ports are the mutex ------------------------------------------ */
  const api = new LocalApi({ service, onDrain: () => { void stop(); } });
  const mcp = new McpHttp({ service, uiPort: null });
  let mcpHolder: LoopbackListener;
  try {
    localPort = await api.listen(localPortWanted);
    mcpHolder = await LoopbackListener.bind(mcp.handler, mcpPortWanted);
    mcpPort = mcpHolder.port;
  } catch (err) {
    await api.close();
    await service.stop();
    if (err instanceof PortConflict) {
      const other = await heldByCore(err.port);
      if (other) {
        const local = other.ports?.local ??
          (err.port === localPortWanted ? err.port : localPortWanted);
        const mcpPortOfOther = other.ports?.mcp ?? (err.port === mcpPortWanted ? err.port : mcpPortWanted);
        out(alreadyRunning(other.pid, local, mcpPortOfOther));
        return 0;
      }
      return fail(portHint(err, localPortWanted, mcpPortWanted));
    }
    throw err;
  }
  service.ports = { local: localPort, mcp: mcpPort };
  mcp.setUiPort(localPort);
  mcp.start();

  /* -- 4. up, then until told to stop -------------------------------------- */
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    stopping = (async () => {
      try {
        await service.drain();
      } catch (err) {
        process.stderr.write(`rao core: drain error — ${String((err as Error)?.message ?? err)}\n`);
      }
      await api.close();
      await mcp.close();
      await mcpHolder.close();
      await removeRuntime();
      resolveExit(0);
    })();
    return stopping;
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    service.log.info(`signal ${signal}: draining`);
    void stop();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await service.start();
    await writeRuntime({
      pid: process.pid,
      instanceId: service.instanceId,
      startedAt: service.startedAt,
      version: RAO_VERSION,
      ports: { local: localPort, mcp: mcpPort },
    });
  } catch (err) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await api.close();
    await mcp.close();
    await mcpHolder.close();
    await service.stop();
    return fail(`cannot start — ${String((err as Error)?.message ?? err)}`);
  }
  out(
    `rao core ${RAO_VERSION} started (pid ${process.pid})\n` +
    `  local API  http://127.0.0.1:${localPort}\n` +
    `  MCP        http://127.0.0.1:${mcpPort}/mcp\n` +
    `  state      ${service.paths.root}`,
  );

  const code = await exited;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return code;
}

function alreadyRunning(pid: number | undefined, local: number, mcp: number): string {
  return `rao core is already running${pid !== undefined ? ` (pid ${pid})` : ""}\n` +
    `  local API  http://127.0.0.1:${local}\n` +
    `  MCP        http://127.0.0.1:${mcp}/mcp`;
}

function portHint(err: PortConflict, local: number, mcp: number): string {
  const key = err.port === local ? "localPort" : err.port === mcp ? "mcpPort" : null;
  const change = key
    ? ` Or change core.${key} in ${statePaths().config} — the ports never drift on their own.`
    : "";
  if (err.code === "EACCES") {
    return `cannot bind ${err.host}:${err.port}: access denied. On Windows this usually means ` +
      "the port lies in a range Hyper-V or WSL2 reserved — check with\n" +
      `  netsh interface ipv4 show excludedportrange protocol=tcp` + change;
  }
  return `${err.host}:${err.port} is held by another program that is not a rao core; ` +
    `stop it or rao will not start.${change}`;
}
