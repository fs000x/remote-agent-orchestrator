/**
 * MCP over HTTP (DESIGN-V2 §9.2): the 9 tools on 127.0.0.1:9731/mcp.
 *
 * Why HTTP: an MCP host's stdio server lives as long as the host's session.
 * A goal that outlives it used to be lost with it. Over HTTP the tools are a
 * window into the core; the host disconnecting, crashing or being restarted
 * does not touch the goal, and the next host — or a second one at the same
 * time — sees the same goals and the same receipts.
 *
 *   auth     Authorization: Bearer <mcp token> — a different value from the
 *            local API token; it reaches the tools and nothing else
 *   guards   the loopback Host / Origin checks of httpguard.ts
 *   session  Mcp-Session-Id; one McpServer + one transport per session,
 *            because a server binds exactly one transport
 *   shape    POST /mcp answers application/json (enableJsonResponse):
 *            every tool is a plain request/response
 *
 * The port never drifts (D15): client configs name 127.0.0.1:9731/mcp.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LIMITS } from "../protocol.js";
import { RAO_VERSION } from "../version.js";
import { tokenEquals } from "./credentials.js";
import {
  bearer, checkHost, checkOrigin, errorOf, readJsonBody, sendJson, statusFor, uiOrigins,
} from "./httpguard.js";
import type { GoalOrigin } from "../orchestrator.js";
import { registerTools } from "./tools.js";
import type { CoreService } from "./service.js";

/** a session nobody has used for this long is dropped (a host that crashed
 *  never sends DELETE) */
const SESSION_IDLE_MS = 30 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

interface Session {
  id: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  /** from the client's initialize */
  client: { name: string; version: string };
  lastSeen: number;
  lastOrigin: GoalOrigin;
}

export interface McpHttpOptions {
  service: CoreService;
  /** loopback port of the local API: the origin the local UI calls from */
  uiPort?: number | null;
  sessionIdleMs?: number;
  now?: () => number;
}

/** A JSON-RPC error in the shape the SDK's transports use */
function rpcError(res: ServerResponse, status: number, code: number, message: string, data?: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code, message, ...(data !== undefined ? { data } : {}) },
    id: null,
  });
}

export class McpHttp {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;
  private readonly idleMs: number;
  private sweepTimer: NodeJS.Timeout | null = null;
  /** loopback port of the local API: the origin the local UI calls from */
  private uiPort: number | null;
  /** the handler for LoopbackListener.bind() */
  readonly handler: RequestListener;

  constructor(private readonly opts: McpHttpOptions) {
    this.now = opts.now ?? Date.now;
    this.idleMs = opts.sessionIdleMs ?? SESSION_IDLE_MS;
    this.uiPort = opts.uiPort ?? null;
    this.handler = (req, res) => {
      void this.handle(req, res).catch((err) => {
        opts.service.log.error("mcp request failed", { error: String(err) });
        rpcError(res, 500, -32603, "Internal error");
      });
    };
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /** the local API's port becomes known after it is bound */
  setUiPort(port: number | null): void {
    this.uiPort = port;
  }

  /** starts the idle sweep (call once the listener is bound) */
  start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  /** drop sessions idle for longer than the limit; returns how many */
  sweep(): number {
    let dropped = 0;
    for (const [id, s] of this.sessions) {
      if (this.now() - s.lastSeen < this.idleMs) continue;
      this.sessions.delete(id);
      void s.server.close().catch(() => {});
      dropped++;
    }
    return dropped;
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((s) => s.server.close().catch(() => {})));
  }

  private allowedOrigins(): string[] {
    return this.uiPort === null ? [] : uiOrigins(this.uiPort);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const s = this.opts.service;
    const guard = checkHost(req) ?? checkOrigin(req, this.allowedOrigins());
    if (guard) return rpcError(res, 403, -32000, guard.message, { code: guard.code });

    const token = bearer(req);
    if (!token) return rpcError(res, 401, -32000, "Authorization: Bearer <MCP token> required", { code: "AUTH_REQUIRED" });
    if (!tokenEquals(token, s.creds.mcpToken)) {
      return rpcError(res, 401, -32000, "unknown MCP token", { code: "LOCAL_TOKEN_INVALID" });
    }

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path !== "/mcp") return rpcError(res, 404, -32601, `no such endpoint: ${path}`);

    const id = req.headers["mcp-session-id"];
    if (id === undefined) {
      // only an initialize POST opens a session; every other session-less
      // POST is a protocol error and must NOT create a transport (a fresh
      // transport answers "Bad Request: Server not initialized" and leaks
      // a log warning — seen when a host pipelines notifications/tools after
      // initialize before the Mcp-Session-Id header came back)
      if ((req.method ?? "").toUpperCase() !== "POST") {
        return rpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
      }
      let body: unknown;
      try {
        body = await readJsonBody(req, LIMITS.httpBodyMax);
      } catch (err) {
        const e = errorOf(err);
        return rpcError(res, statusFor(e.code), -32000, e.message, { code: e.code });
      }
      const messages = Array.isArray(body) ? body : [body];
      const isInitialize = messages.some((m) =>
        m !== null && typeof m === "object" &&
        (m as { method?: unknown }).method === "initialize");
      if (!isInitialize) {
        return rpcError(res, 400, -32000,
          "Bad Request: Mcp-Session-Id header is required (initialize first)");
      }
      const session = await this.openSession();
      await session.transport.handleRequest(req, res, body);
      // not an initialize after all: nothing was registered, release it
      if (!session.id) await session.server.close().catch(() => {});
      return;
    }
    const session = this.sessions.get(String(id));
    // 404 is what tells a client its session is gone and it must initialize again
    if (!session) return rpcError(res, 404, -32001, "Session not found");
    session.lastSeen = this.now();
    await session.transport.handleRequest(req, res);
  }

  private async openSession(): Promise<Session> {
    const s = this.opts.service;
    const session: Session = {
      id: "",
      server: null!,
      transport: null!,
      client: { name: "unknown", version: "" },
      lastSeen: this.now(),
      lastOrigin: { client: "unknown", session: "" },
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      maxRequestBodySize: LIMITS.httpBodyMax,
      onsessioninitialized: (id) => {
        session.id = id;
        session.lastSeen = this.now();
        this.sessions.set(id, session);
        s.log.info("mcp session opened", { session: id });
      },
      onsessionclosed: (id) => {
        this.sessions.delete(id);
        s.log.info("mcp session closed", { session: id });
      },
    });
    transport.onerror = (err) => s.log.warn("mcp session error", { error: String((err as Error)?.message ?? err) });
    const server = new McpServer({ name: "remote-agent-orchestrator", version: RAO_VERSION });
    registerTools(server, s, {
      // read at call time: the client's name arrives with its initialize
      origin: () => ({ client: session.client.name, session: session.id }),
    });
    await server.connect(transport);
    // see the initialize before the server handles it: that is where the
    // client's name is (origin of every goal it dispatches, §9.3)
    const inner = transport.onmessage!;
    transport.onmessage = (message, extra) => {
      const m = message as { method?: string; params?: { clientInfo?: { name?: string; version?: string } } };
      if (m?.method === "initialize" && m.params?.clientInfo) {
        session.client = {
          name: String(m.params.clientInfo.name ?? "unknown").slice(0, 64),
          version: String(m.params.clientInfo.version ?? ""),
        };
      }
      inner(message, extra);
    };
    session.server = server;
    session.transport = transport;
    return session;
  }
}
