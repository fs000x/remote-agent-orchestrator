/**
 * Single instance and instance discovery (DESIGN-V2 §5.2, §5.3).
 *
 * The listening port is the mutex: the operating system grants it to one
 * process and takes it back when that process dies, whatever way it died.
 * `core/runtime.json` is only for discovery — which ports, which instance —
 * and may be stale; it is never trusted on its own.
 *
 *   9730 and 9731 never drift (D15): MCP client configs name
 *   127.0.0.1:9731/mcp literally, and two cores that drifted apart would
 *   both believe they were the instance.
 */
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import { parseJsonStrict, writeFileAtomic } from "./jsonfile.js";
import { statePaths } from "./paths.js";

/** marks a /api/health answer as "a rao core", whoever else may answer */
export const CORE_SERVICE = "rao-core";

const HealthSchema = z.object({
  service: z.literal(CORE_SERVICE),
  instanceId: z.string().min(1),
  version: z.string().optional(),
  pid: z.number().optional(),
  draining: z.boolean().optional(),
  ports: z.object({ local: z.number().nullable(), mcp: z.number().nullable() }).optional(),
  link: z.unknown().optional(),
});
export type HealthInfo = z.infer<typeof HealthSchema>;

const RuntimeSchema = z.object({
  pid: z.number(),
  instanceId: z.string().min(1),
  startedAt: z.number(),
  version: z.string(),
  ports: z.object({ local: z.number(), mcp: z.number() }),
});
export type RuntimeInfo = z.infer<typeof RuntimeSchema>;

export function healthPath(): string {
  return "/api/health";
}

/** GET /api/health on a loopback port. Null when nothing answers, nothing
 *  readable answers, or whatever answers is not a rao core. */
export async function fetchHealth(
  port: number,
  timeoutMs = 800,
): Promise<HealthInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${healthPath()}`, {
      signal: AbortSignal.timeout(timeoutMs),
      // no Origin, the loopback Host a browser-less client sends by default
    });
    if (!res.ok) return null;
    // the API answers in its envelope; a bare object is accepted too so the
    // probe does not depend on the envelope shape
    const body = (await res.json()) as { ok?: unknown; data?: unknown };
    const r = HealthSchema.safeParse(body && typeof body === "object" && "data" in body ? body.data : body);
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** the record on disk; null when absent or unreadable (treated as stale) */
export async function readRuntime(path = statePaths().runtime): Promise<RuntimeInfo | null> {
  if (!existsSync(path)) return null;
  try {
    const r = RuntimeSchema.safeParse(parseJsonStrict(await readFile(path, "utf8"), path));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export function writeRuntime(info: RuntimeInfo, path = statePaths().runtime): Promise<void> {
  return writeFileAtomic(path, `${JSON.stringify(info, null, 2)}\n`);
}

export function removeRuntime(path = statePaths().runtime): Promise<void> {
  return rm(path, { force: true });
}

/* ------------------------------------------------------------------ *
 * port binding
 * ------------------------------------------------------------------ */

export class PortConflict extends Error {
  constructor(
    /** the port, and the address whose bind failed ("::1" when only IPv6 failed) */
    readonly port: number,
    readonly host: string,
    /** EADDRINUSE: taken; EACCES: inside a Windows excluded port range */
    readonly code: string,
  ) {
    super(
      code === "EACCES"
        ? `cannot bind ${host}:${port} (EACCES)`
        : `${host}:${port} is already in use`,
    );
    this.name = "PortConflict";
  }
}

/** codes that mean "this system has no IPv6 loopback", not "taken" */
const NO_IPV6 = new Set(["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT", "EADDRFAMILY"]);

function listenOnce(server: Server, host: string, port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      clean();
      resolve(err.code ?? "EUNKNOWN");
    };
    const onListening = (): void => {
      clean();
      resolve(null);
    };
    const clean = (): void => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host, port, exclusive: true });
  });
}

/**
 * A request handler bound to the loopback address(es) of one port.
 *
 * One `http.Server` cannot listen twice (ERR_SERVER_ALREADY_LISTEN), so the
 * IPv4 and the IPv6 loopback are two servers with the same handler. `::1`
 * is skipped on a system without an IPv6 loopback; if it is TAKEN the whole
 * bind is undone and reported — a core answering on IPv4 while something
 * else sits on [::1]:port would not be the single instance.
 *
 * Port 0 asks for any free port and binds IPv4 only (tests).
 */
export class LoopbackListener {
  private constructor(
    readonly port: number,
    private readonly servers: Server[],
  ) {}

  static async bind(
    handler: RequestListener,
    port: number,
  ): Promise<LoopbackListener> {
    const v4 = createServer(handler);
    const code = await listenOnce(v4, "127.0.0.1", port);
    if (code) throw new PortConflict(port, "127.0.0.1", code);
    if (port === 0) {
      const addr = v4.address();
      if (addr === null || typeof addr === "string") {
        await closeServer(v4);
        throw new Error("server did not report its port");
      }
      return new LoopbackListener(addr.port, [v4]);
    }
    const v6 = createServer(handler);
    const code6 = await listenOnce(v6, "::1", port);
    if (code6 && !NO_IPV6.has(code6)) {
      await closeServer(v4);
      throw new PortConflict(port, "::1", code6);
    }
    return new LoopbackListener(port, code6 ? [v4] : [v4, v6]);
  }

  close(): Promise<void> {
    return Promise.all(this.servers.map(closeServer)).then(() => undefined);
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

/** Probe a taken port for a rao core. A core that has just bound its port
 *  may not answer for a moment (two `rao core` racing), so the probe is
 *  repeated for `patienceMs` before the answer is "not rao". */
export async function heldByCore(port: number, patienceMs = 3000): Promise<HealthInfo | null> {
  const deadline = Date.now() + patienceMs;
  for (;;) {
    const health = await fetchHealth(port);
    if (health) return health;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Holds the MCP port until the core is up: answers CORE_DRAINING so a
 *  client that arrives early retries instead of treating it as a dead endpoint. */
export function placeholderHandler(): RequestListener {
  return (_req, res) => {
    res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"ok":false,"error":{"code":"CORE_DRAINING","message":"core is starting","retryable":true}}');
  };
}
