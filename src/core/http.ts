/**
 * Local API (DESIGN-V2 §9.1): what the CLI and the local UI call.
 *
 * Loopback only. Every route but /api/health needs the local API token
 * (`Authorization: Bearer`, core/credentials.json). The MCP token is a
 * different value on purpose: it reaches the 9 tools and nothing here.
 *
 *   GET  /api/health                      public — instance probe
 *   GET  /api/config                      PUT = JSON merge patch
 *   GET  /api/node                        this machine's identity
 *   GET  /api/nodes                       the server's directory
 *   GET  /api/devices                     v1 SSH devices (transitional)
 *   POST /api/goals                       dispatch; needs operationId
 *   GET  /api/goals?state=&origin=        goals in memory
 *   GET  /api/goals/:goalId               live snapshot, else the record
 *   GET  /api/goals/:goalId/events        SSE, resume with ?afterSeq=
 *   POST /api/goals/:goalId/steer|cancel  need operationId
 *   POST /api/dags                        DAG dispatch; needs operationId
 *   GET  /api/dags/:dagId
 *   POST /api/collect
 *   GET  /api/reports                     ?action=list|get|diff&file=&fileB=
 *   GET  /api/logs?tail=N                 redacted
 *   POST /api/env/refresh                 take the caller's PATH
 *   POST /api/join                        {"bundle":"rao-join://…"}
 *   ANY  /api/remote/<op>                 forward an admin frame (admin role)
 *   POST /api/admin/drain                 stop: drain, then exit
 *   POST /api/admin/token/rotate          {"which":"api"|"mcp"}
 *   GET  / , /assets/*                    the local UI (dist/web), no token
 *
 * Envelope: {"ok":true,"data":…} or {"ok":false,"error":{code,message,
 * retryable,details}}. Errors carry the stable codes of protocol.ts.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ErrorCode, LIMITS, RaoError } from "../protocol.js";
import { tokenEquals } from "./credentials.js";
import {
  bearer, checkHost, checkOrigin, errorOf, readJsonBody, sendJson, statusFor, uiOrigins,
} from "./httpguard.js";
import { LoopbackListener } from "./instance.js";
import type { GoalOrigin, RunLogEntry } from "../orchestrator.js";
import type { CoreService } from "./service.js";

const SSE_HEARTBEAT_MS = 15_000;

export interface LocalApiOptions {
  service: CoreService;
  /** runs after /api/admin/drain has answered */
  onDrain?: () => void;
  /** the built UI (dist/web); null = do not serve one (tests) */
  webRoot?: string | null;
}

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[]) => Promise<void>;

interface Route {
  method: string;
  pattern: RegExp;
  /** reachable without the token (health only) */
  public?: boolean;
  handler: Handler;
}

export class LocalApi {
  private listener: LoopbackListener | null = null;
  private readonly routes: Route[] = [];
  private readonly streams = new Set<ServerResponse>();
  /** loopback port this listener answers on (for the Origin allow-list) */
  private port: number | null = null;

  constructor(private readonly opts: LocalApiOptions) {
    this.buildRoutes();
  }

  /** Bind the loopback address(es) of `port`; 0 = any free port (tests).
   *  The port is the mutex: PortConflict when another process holds it. */
  async listen(port: number): Promise<number> {
    this.listener = await LoopbackListener.bind(
      (req, res) => { void this.handle(req, res).catch((err) => this.fail(res, err)); },
      port,
    );
    this.port = this.listener.port;
    return this.port;
  }

  get boundPort(): number | null {
    return this.port;
  }

  /* ---------------- routing ---------------- */

  private route(method: string, pattern: RegExp, handler: Handler, opts: { public?: boolean } = {}): void {
    this.routes.push({ method, pattern, handler, public: opts.public });
  }

  private buildRoutes(): void {
    const s = this.opts.service;
    // the one public route: it is what an instance probe reads
    this.route("GET", /^\/api\/health$/, async (_req, res) => this.ok(res, s.health()), { public: true });
    this.route("GET", /^\/api\/config$/, async (_req, res) => this.ok(res, s.getConfig()));
    this.route("PUT", /^\/api\/config$/, async (req, res) =>
      this.ok(res, await s.updateConfig(await readJsonBody(req, LIMITS.httpBodyMax))));
    this.route("GET", /^\/api\/node$/, async (_req, res) => this.ok(res, s.nodeInfo()));
    this.route("GET", /^\/api\/nodes$/, async (_req, res) => this.ok(res, await s.listNodes()));
    this.route("GET", /^\/api\/devices$/, async (_req, res) => this.ok(res, { devices: await s.listDevices() }));
    this.route("POST", /^\/api\/goals$/, async (req, res) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      this.ok(res, await s.dispatch(requireOperationId(body), body, originOf(req)));
    });
    this.route("GET", /^\/api\/goals$/, async (req, res) => {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      this.ok(res, {
        goals: s.listGoals({ state: q.get("state") ?? undefined, origin: q.get("origin") ?? undefined }),
      });
    });
    this.route("GET", /^\/api\/goals\/(?<goalId>[^/]+)$/, async (_req, res, params) =>
      this.ok(res, await s.status(params[0]!)));
    this.route("GET", /^\/api\/goals\/(?<goalId>[^/]+)\/events$/, async (req, res, params) =>
      this.events(req, res, params[0]!));
    this.route("POST", /^\/api\/goals\/(?<goalId>[^/]+)\/steer$/, async (req, res, params) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      body.goalId = params[0];
      this.ok(res, await s.steer(requireOperationId(body), body));
    });
    this.route("POST", /^\/api\/goals\/(?<goalId>[^/]+)\/cancel$/, async (req, res, params) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      body.goalId = params[0];
      this.ok(res, await s.cancel(requireOperationId(body), body));
    });
    this.route("POST", /^\/api\/dags$/, async (req, res) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      this.ok(res, await s.dispatchDag(requireOperationId(body), body, originOf(req)));
    });
    this.route("GET", /^\/api\/dags\/(?<dagId>[^/]+)$/, async (_req, res, params) =>
      this.ok(res, await s.dagStatus(params[0]!)));
    this.route("POST", /^\/api\/collect$/, async (req, res) =>
      this.ok(res, await s.collect(await readJsonBody(req, LIMITS.httpBodyMax))));
    this.route("GET", /^\/api\/reports$/, async (req, res) => {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      this.ok(res, await s.reports({
        action: q.get("action") ?? undefined,
        file: q.get("file") ?? undefined,
        fileB: q.get("fileB") ?? undefined,
      }));
    });
    this.route("GET", /^\/api\/logs$/, async (req, res) => {
      const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
      const tail = Math.max(1, Math.min(2000, Number(q.get("tail")) || 200));
      this.ok(res, { lines: s.logs(tail) });
    });
    this.route("POST", /^\/api\/env\/refresh$/, async (req, res) =>
      this.ok(res, await s.envRefresh(await readJsonBody(req, LIMITS.httpBodyMax))));
    this.route("GET", /^\/api\/env$/, async (_req, res) =>
      this.ok(res, { env: await s.envSnapshot() }));
    this.route("POST", /^\/api\/admin\/drain$/, async (_req, res) => {
      // refuse new work first, answer second, hand over to the process last:
      // a dispatch racing `rao stop` must lose
      this.opts.service.beginDrain();
      this.ok(res, { draining: true });
      setImmediate(() => this.opts.onDrain?.());
    });
    this.route("POST", /^\/api\/join$/, async (req, res) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      if (typeof body.bundle !== "string" || !body.bundle.trim()) {
        throw new RaoError(ErrorCode.InvalidMessage, "bundle (rao-join://…) is required");
      }
      this.ok(res, await s.joinBundle(body.bundle));
    });
    this.route("ANY", /^\/api\/remote\/(?<op>[A-Za-z0-9._-]+)$/, async (req, res, params) => {
      const method = (req.method ?? "GET").toUpperCase();
      const body = method === "GET" || method === "HEAD"
        ? {} : asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      const paramsObj = body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? body.params as Record<string, unknown>
        : body;
      const out = await s.adminRemote(params[0]!, paramsObj);
      if (params[0] === "bundles.create") this.okRaw(res, out);
      else this.ok(res, out);
    });
    this.route("POST", /^\/api\/admin\/token\/rotate$/, async (req, res) => {
      const body = asRecord(await readJsonBody(req, LIMITS.httpBodyMax));
      const which = body.which;
      if (which !== "api" && which !== "mcp") {
        throw new RaoError(ErrorCode.InvalidMessage, 'which must be "api" or "mcp"');
      }
      this.ok(res, await s.rotateToken(which));
    });
  }

  /* ---------------- request pipeline ---------------- */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const hostGuard = checkHost(req);
    if (hostGuard) throw hostGuard;

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const method = (req.method ?? "GET").toUpperCase();
    // the local UI is static files from dist/web, served without a token
    if (method === "GET" || method === "HEAD") {
      if (await this.serveWeb(req, res, path)) return;
    }
    const originGuard = checkOrigin(req, this.allowedOrigins());
    if (originGuard) throw originGuard;
    // exec, not matchAll: the route patterns carry no /g flag
    const matches = this.routes.map((r) => ({ route: r, m: r.pattern.exec(path) }));
    const hit = matches.filter((x): x is { route: Route; m: RegExpExecArray } => x.m !== null);
    if (hit.length === 0) {
      throw new RaoError(ErrorCode.MethodNotFound, `no such route: ${method} ${path}`);
    }
    const found = hit.find((x) => x.route.method === method || x.route.method === "ANY");
    if (!found) {
      throw new RaoError(
        ErrorCode.MethodNotFound,
        `${method} is not allowed on ${path} (use ${hit.map((x) => x.route.method).filter((m) => m !== "ANY").join(", ")})`,
      );
    }
    const route = found.route;

    // every route but /api/health needs the local API token
    if (!route.public) {
      const token = bearer(req);
      if (!token) {
        throw new RaoError(ErrorCode.AuthRequired, "Authorization: Bearer <local API token> required");
      }
      if (!tokenEquals(token, this.opts.service.creds.apiToken)) {
        throw new RaoError(ErrorCode.LocalTokenInvalid, "unknown local API token (rao token)");
      }
    }
    await route.handler(req, res, found.m.slice(1));
  }

  /** serve the built SPA: index.html + hashed assets, nothing else */
  private async serveWeb(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const root = this.opts.webRoot === undefined ? defaultWebRoot() : this.opts.webRoot;
    if (!root || !existsSync(join(root, "index.html"))) return false;
    if (path !== "/" && path !== "/index.html" && path !== "/favicon.svg" && !path.startsWith("/assets/")) {
      return false;
    }
    const rel = path === "/" ? "index.html" : path.slice(1);
    if (rel !== "index.html" && rel !== "favicon.svg" && !/^assets\/[A-Za-z0-9._-]+$/.test(rel)) return false;
    let data: Buffer;
    try {
      data = await readFile(join(root, rel));
    } catch {
      return false;
    }
    const type = rel.endsWith(".html") ? "text/html; charset=utf-8"
      : rel.endsWith(".js") ? "text/javascript; charset=utf-8"
        : rel.endsWith(".css") ? "text/css; charset=utf-8"
          : rel.endsWith(".svg") ? "image/svg+xml"
            : rel.endsWith(".png") ? "image/png"
              : rel.endsWith(".ico") ? "image/x-icon"
                : "application/octet-stream";
    const headers: Record<string, string> = {
      "content-type": type,
      "content-length": String(data.length),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    };
    if (rel.endsWith(".html")) {
      headers["content-security-policy"] = "default-src 'self'; frame-ancestors 'none'";
    }
    res.writeHead(200, headers);
    res.end(req.method === "HEAD" ? undefined : data);
    return true;
  }

  private allowedOrigins(): string[] {
    return this.port === null ? [] : uiOrigins(this.port);
  }

  /** every secret the core knows of stays out of what it sends */
  private redact<T>(data: T): T {
    return this.opts.service.log.redactor.json(data);
  }

  private ok(res: ServerResponse, data: unknown): void {
    if (!res.headersSent) sendJson(res, 200, { ok: true, data: this.redact(data) });
    else res.end();
  }

  /** the one response that carries a freshly minted join bundle (DESIGN-V2
   *  §6.5: `bundles.create` returns the text only this once). The local UI
   *  must show it to the administrator; logs and every other response stay
   *  redacted. */
  private okRaw(res: ServerResponse, data: unknown): void {
    if (!res.headersSent) sendJson(res, 200, { ok: true, data });
    else res.end();
  }

  private fail(res: ServerResponse, err: unknown): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    const error = errorOf(err);
    sendJson(res, statusFor(error.code), { ok: false, error });
  }

  /* ---------------- SSE ---------------- */

  /** A goal's log as server-sent events. `afterSeq` resumes where a dropped
   *  connection stopped; if that part of the log was trimmed, the client
   *  gets a snapshot instead and starts over. Ends with a "done" entry. */
  private async events(req: IncomingMessage, res: ServerResponse, goalId: string): Promise<void> {
    const s = this.opts.service;
    const q = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const afterSeq = Math.max(0, Number(q.get("afterSeq")) || 0);
    const run = s.orch.getRun(goalId);
    const record = run ? null : await s.orch.lookup(goalId);
    if (!run && !record) throw new RaoError(ErrorCode.GoalNotFound, `no such goalId: ${goalId}`);

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 2000\n\n");
    this.streams.add(res);
    let last = afterSeq;
    let closed = false;
    const write = (event: string, id: number | undefined, data: unknown): void => {
      if (closed || res.writableEnded) return;
      res.write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(this.redact(data))}\n\n`);
    };
    const finish = (): void => {
      closed = true;
      clearInterval(heartbeat);
      unsub?.();
      this.streams.delete(res);
      res.end();
    };
    const heartbeat = setInterval(() => { if (!closed) res.write(`: ping\n\n`); }, SSE_HEARTBEAT_MS);
    let unsub: (() => void) | undefined;

    if (!run) {
      // not in memory any more: everything there is, then done
      write("snapshot", undefined, record);
      write("done", afterSeq, { goalId, state: record!.state });
      finish();
      return;
    }
    const first = run.log[0]?.seq ?? 1;
    if (afterSeq > 0 && afterSeq < first - 1) {
      write("snapshot", undefined, run.snapshot(LIMITS.eventBuffer));
      last = 0;
    }
    // subscribe before replaying, and skip by seq: nothing is missed or doubled
    unsub = run.subscribe((entry: RunLogEntry) => {
      if (entry.seq <= last) return;
      last = entry.seq;
      write(entry.type, entry.seq, entry);
      if (entry.type === "done") finish();
    });
    for (const entry of run.log) {
      if (entry.seq <= last) continue;
      last = entry.seq;
      write(entry.type, entry.seq, entry);
      if (entry.type === "done") {
        finish();
        return;
      }
    }
    req.on("close", finish);
  }

  /* ---------------- lifecycle ---------------- */

  /** End every open event stream (drain, tests) */
  closeStreams(): void {
    for (const res of this.streams) res.end();
    this.streams.clear();
  }

  close(): Promise<void> {
    this.closeStreams();
    return this.listener?.close() ?? Promise.resolve();
  }
}

/** dist/web next to the compiled core (src/web has no build in tree) */
function defaultWebRoot(): string | null {
  try {
    const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web");
    return existsSync(join(dir, "index.html")) ? dir : null;
  } catch {
    return null;
  }
}

function asRecord(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RaoError(ErrorCode.InvalidMessage, "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requireOperationId(body: Record<string, unknown>): string {
  const id = body.operationId;
  if (typeof id !== "string" || !id.trim()) {
    throw new RaoError(ErrorCode.InvalidMessage, "operationId is required (idempotency key)");
  }
  return id;
}

/** who is calling over the local API: the bearer token says "this machine";
 *  a client may name itself in X-Rao-Client (rao run, the UI). There is no
 *  session here — MCP sessions carry one. */
function originOf(req: IncomingMessage): GoalOrigin {
  const client = String(req.headers["x-rao-client"] ?? "local").trim().slice(0, 64) || "local";
  return { client, session: "" };
}