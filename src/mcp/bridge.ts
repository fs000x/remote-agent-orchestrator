/**
 * The stdio bridge behind `rao mcp` (DESIGN-V2 §9.2).
 *
 * MCP hosts that only speak stdio start `rao mcp` as a subprocess. The
 * bridge forwards what the host writes on stdin to the core's MCP endpoint
 * (POST /mcp) and writes the answers back on stdout. It holds no
 * orchestrator, no link and no goals: the core does. A host that exits, or
 * a second host starting, changes nothing about the goals.
 *
 *   stdio side: one JSON-RPC message per line (the MCP stdio transport)
 *   HTTP side:  the Streamable HTTP transport, session header and protocol
 *               version header included
 *
 * Field lessons (AGENTS.md §4.6): when the stdin pump dies the bridge exits
 * with 3, so the host sees EOF instead of waiting on a process that will
 * never answer. Same for a dead stdout: the host is gone.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { ErrorCode } from "../protocol.js";
import { MUTATING_OPERATIONS } from "../ledger.js";
import { handshake, type Handshake } from "../core/client.js";
import { RAO_VERSION } from "../version.js";

export interface BridgeOptions {
  /** MCP port of the core */
  port: number;
  token: string;
  /** the version gate; ok when there is nothing to warn about */
  handshake: Handshake;
  input: Readable;
  output: Writable;
  log?: (line: string) => void;
  /** test seam */
  fetch?: typeof fetch;
}

interface JsonRpc {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/** the largest line the bridge will accept from either side */
const LINE_MAX = 4 * 1024 * 1024;

export class Bridge {
  private sessionId: string | null = null;
  private protocol: string | null = null;
  private warned = false;
  private unreachableWarned = false;
  private readonly url: string;
  private readonly log: (line: string) => void;
  private readonly fetchImpl: typeof fetch;
  /** serializes request starts until the session id is known: a host may
   *  write initialize, notifications/initialized and tools/list back-to-back,
   *  and the later lines must not reach the core before the initialize
   *  response's Mcp-Session-Id is captured (they would arrive session-less
   *  and each open a fresh, uninitialized transport → "Server not
   *  initialized"). Once the session exists, requests run concurrently. */
  private startChain: Promise<void> = Promise.resolve();
  /** single-flight re-initialize after the core forgot our session (restart
   *  or idle sweep): the host keeps its stdio connection and never notices */
  private reinitPromise: Promise<boolean> | null = null;

  constructor(private readonly opts: BridgeOptions) {
    this.url = `http://127.0.0.1:${opts.port}/mcp`;
    this.log = opts.log ?? ((line) => process.stderr.write(`${line}\n`));
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Run until the input ends. Resolves with the exit code:
   *  0 input closed (the host is done), 3 the pump or the output died. */
  run(): Promise<number> {
    const { input, output } = this.opts;
    return new Promise<number>((resolve) => {
      let settled = false;
      const finish = (code: number): void => {
        if (settled) return;
        settled = true;
        rl.close();
        void this.endSession().finally(() => resolve(code));
      };
      const rl = createInterface({
        input,
        crlfDelay: Infinity, // \r\n is one line ending, never two lines
        terminal: false,
      });
      rl.on("line", (line) => {
        if (this.sessionId) {
          // the session is known: no ordering constraint any more
          void this.forward(line);
          return;
        }
        const prev = this.startChain;
        let open!: () => void;
        this.startChain = new Promise<void>((r) => { open = r; });
        void prev.then(() => this.forward(line, open));
      });
      // "close": the host closed stdin — a normal end
      rl.on("close", () => finish(0));
      // "error" / input "error": the read pump died — never answer, exit 3
      rl.on("error", () => finish(3));
      input.on("error", () => finish(3));
      output.on("error", () => {
        // EPIPE: the host is gone
        settled = true;
        rl.close();
        resolve(3);
      });
    });
  }

  /** DELETE the session so the core drops it (best effort) */
  private async endSession(): Promise<void> {
    if (!this.sessionId) return;
    try {
      await this.fetchImpl(this.url, {
        method: "DELETE",
        headers: this.headers(),
        signal: AbortSignal.timeout(1500),
      });
    } catch { /* the core is gone: nothing to clean up */ }
    this.sessionId = null;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      authorization: `Bearer ${this.opts.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
      ...(this.protocol ? { "mcp-protocol-version": this.protocol } : {}),
      ...extra,
    };
  }

  /** one line from the host → the core; answers go to write().
   *  `release` (when given) opens the ordering gate: called once this line
   *  is fully handled (or on any error path), so the initialize response
   *  and its negotiated protocol version are written before the next
   *  pipelined line is sent. */
  async forward(rawLine: string, release?: () => void): Promise<void> {
    let released = false;
    const open = (): void => {
      if (released) return;
      released = true;
      release?.();
    };
    try {
      await this.forwardInner(rawLine);
    } finally {
      open(); // safety net: every exit path must release the next line
    }
  }

  private async forwardInner(rawLine: string): Promise<void> {
    const line = rawLine.trim();
    if (!line) return;
    if (Buffer.byteLength(line) > LINE_MAX) {
      this.write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "request too large" } });
      return;
    }
    let msg: JsonRpc | JsonRpc[];
    try {
      msg = JSON.parse(line) as JsonRpc | JsonRpc[];
    } catch {
      this.write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const ids = requestIds(msg);
    const isInit = isInitializeRequest(msg);
    if (!this.opts.handshake.ok) {
      // §15.4: reads pass with a warning, writes are refused
      if (isMutatingCall(msg)) {
        this.write(errorFor(ids, {
          code: -32000,
          message: `${this.opts.handshake.reason}; ${this.opts.handshake.advice}`,
          data: { code: ErrorCode.UnsupportedVersion, retryable: false },
        }));
        return;
      }
      if (!this.warned) {
        this.warned = true;
        this.log(`[rao-mcp] warning: ${this.opts.handshake.reason}; ${this.opts.handshake.advice}`);
      }
    }
    try {
      if (isInit && this.sessionId) {
        // the host is (re)initializing: drop the old core session so it does
        // not linger until the idle sweep, and do not let the old session id
        // ride along (the core would 404 on it)
        await this.endSession();
        this.protocol = null;
      }
      const usedSid = this.sessionId;
      let res = await this.fetchImpl(this.url, { method: "POST", headers: this.headers(), body: line });
      if (res.status === 404 && usedSid !== null) {
        // the core restarted (or the session was reaped): our session id is
        // gone. Transparently re-initialize and retry this request once, so
        // the host's stdio session keeps working across core restarts.
        try { await res.text(); } catch { /* nothing to read */ }
        if (this.sessionId === usedSid) {
          const ok = await this.reinitialize();
          if (!ok) {
            this.write(errorFor(ids, {
              code: -32000,
              message: "rao core session expired and re-initialize failed; is the core running?",
              data: { code: ErrorCode.TransportLost, retryable: true },
            }));
            return;
          }
        }
        res = await this.fetchImpl(this.url, { method: "POST", headers: this.headers(), body: line });
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      this.unreachableWarned = false;
      if (res.status === 202) return; // notifications only: nothing to answer
      if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        await this.pumpSse(res);
        return;
      }
      const text = await res.text();
      if (!text.trim()) return;
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      if (res.ok) {
        if (body !== null) this.write(body);
        return;
      }
      // an HTTP-level refusal (guards, unknown session, the core stopping)
      const err = (body as { error?: { message?: string; code?: number; data?: unknown } } | null)?.error;
      this.write(errorFor(ids, {
        code: err?.code && typeof err.code === "number" ? err.code : -32000,
        message: err?.message ?? `rao core answered ${res.status}`,
        data: err?.data,
      }));
    } catch (err) {
      if (!this.unreachableWarned) {
        this.unreachableWarned = true;
        this.log(`[rao-mcp] core unreachable on port ${this.opts.port}: ${String((err as Error)?.message ?? err)} (is it running? \`rao start\`)`);
      }
      this.write(errorFor(ids, {
        code: -32000,
        message: "rao core unreachable; start it with `rao start` and retry",
        data: { retryable: true },
      }));
    }
  }

  /** Re-open a core session without the host asking (its stdio session
   *  outlives a core restart). Single-flight: concurrent callers share one
   *  attempt. Resolves true when a new session id was obtained. */
  private reinitialize(): Promise<boolean> {
    if (this.reinitPromise) return this.reinitPromise;
    this.reinitPromise = (async () => {
      try {
        const proto = this.protocol ?? "2025-03-26";
        const line = JSON.stringify({
          jsonrpc: "2.0", id: `rao-reinit-${Date.now()}`,
          method: "initialize",
          params: {
            protocolVersion: proto,
            capabilities: {},
            clientInfo: { name: "rao-mcp-bridge", version: RAO_VERSION },
          },
        });
        const headers = this.headers();
        delete headers["mcp-session-id"];
        delete headers["mcp-protocol-version"];
        const res = await this.fetchImpl(this.url, { method: "POST", headers, body: line });
        const sid = res.headers.get("mcp-session-id");
        let body: { result?: { protocolVersion?: unknown } } | null = null;
        try { body = JSON.parse(await res.text()) as { result?: { protocolVersion?: unknown } }; } catch { /* no body */ }
        if (!res.ok || !sid) return false;
        this.sessionId = sid;
        const negotiated = body?.result?.protocolVersion;
        if (typeof negotiated === "string") this.protocol = negotiated;
        // complete the MCP handshake for the internal session as well
        try {
          const note = await this.fetchImpl(this.url, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          });
          await note.text().catch(() => {});
        } catch { /* best effort; the retried request will show any error */ }
        this.log("[rao-mcp] core session expired; re-initialized");
        return true;
      } catch {
        return false;
      } finally {
        this.reinitPromise = null;
      }
    })();
    return this.reinitPromise;
  }

  /** an SSE response: every event's data is one message */
  private async pumpSse(res: Response): Promise<void> {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    const emit = (frame: string): void => {
      const data = frame.split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) return;
      try {
        this.write(JSON.parse(data));
      } catch { /* not JSON: nothing to forward */ }
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        emit(buf.slice(0, i));
        buf = buf.slice(i + 2);
      }
    }
    if (buf.trim()) emit(buf);
  }

  /** one message to the host. Also remembers the protocol version the core
   *  negotiated, for the header every later request must carry. */
  private write(body: unknown): void {
    const negotiated = (body as { result?: { protocolVersion?: unknown } } | undefined)?.result?.protocolVersion;
    if (typeof negotiated === "string") this.protocol = negotiated;
    let out = typeof body === "string" ? body : JSON.stringify(body);
    if (Buffer.byteLength(out) > LINE_MAX) {
      out = JSON.stringify({
        jsonrpc: "2.0",
        id: idOf(body),
        error: { code: -32600, message: `response exceeds ${LINE_MAX} bytes` },
      });
    }
    this.opts.output.write(`${out}\n`);
  }
}

function requestIds(msg: JsonRpc | JsonRpc[]): Array<number | string> {
  const list = Array.isArray(msg) ? msg : [msg];
  return list.filter((m) => m.id !== undefined && m.id !== null).map((m) => m.id as number | string);
}

function idOf(body: unknown): number | string | null {
  const m = body as JsonRpc | JsonRpc[] | null;
  if (Array.isArray(m)) return m[0]?.id ?? null;
  return m && !Array.isArray(m) ? m.id ?? null : null;
}

function isMutatingCall(msg: JsonRpc | JsonRpc[]): boolean {
  const list = Array.isArray(msg) ? msg : [msg];
  return list.some((m) => m.method === "tools/call" &&
    MUTATING_OPERATIONS.has(String((m.params as { name?: string } | undefined)?.name)));
}

function isInitializeRequest(msg: JsonRpc | JsonRpc[]): boolean {
  const list = Array.isArray(msg) ? msg : [msg];
  return list.some((m) => m.method === "initialize");
}

/** errors of the SDK transports carry `id: null`; the host needs its own ids */
function errorFor(ids: Array<number | string>, error: { code: number; message: string; data?: unknown }): JsonRpc | JsonRpc[] {
  const one = (id: number | string | null): JsonRpc => ({ jsonrpc: "2.0", id, error });
  if (ids.length === 0) return one(null); // a notification that could not be delivered
  return ids.length === 1 ? one(ids[0]!) : ids.map(one);
}

/** `rao mcp --stdio`: check versions, run the bridge over the process's
 *  stdio. Exit codes: 0 host done, 3 pump died. */
export async function runStdioBridge(core: { mcp: number; version: string }, token: string): Promise<number> {
  const bridge = new Bridge({
    port: core.mcp,
    token,
    handshake: handshake(core.version),
    input: process.stdin,
    output: process.stdout,
  });
  return bridge.run();
}
