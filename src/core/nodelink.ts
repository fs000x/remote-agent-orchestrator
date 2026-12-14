/**
 * NodeLink — the node's one outbound link to the rao server (rao-link/2,
 * DESIGN-V2 §6). Every node type uses it: one node identity, one link.
 *
 * Register (v2):
 *   → register {link:2, nodeId, sec:"noise-ik-v2", e, s, pl}
 *       pl (encrypted) = {roles, caps, enroll?: {token}}
 *   ← {type:"registered", e, pl}
 *       pl (encrypted) = {nodeId, roles, serverVersion, session}
 *   → confirm {session}                       (first encrypted frame)
 *   ← ready                                   (now online; old link replaced)
 *
 * The prologue binds nodeId (`rao-node-link|v2|<nodeId>`). The first
 * registration is the one exception to "initiator key == registered key":
 * its trust comes from the bundle token in the encrypted payload. After
 * that the key must match the registered one, or IDENTITY_MISMATCH.
 *
 * Liveness (§6.3, AGENTS.md §4.4): connect() without an idle timeout, a
 * one-shot connect guard, setNoDelay after connect, kernel keepalive; an
 * application ping right after registration and every 15 s with a 45 s pong
 * deadline; redial with 0.5 s → 30 s backoff and jitter; a self-heal hook
 * after repeated failed connects; a redial long before the 32-bit frame
 * counter can wrap. A quiet link that answers pings is never closed.
 *
 * A link told `replaced` (another connection with the same nodeId) stays
 * away for 10 minutes instead of kicking the other one back; `revoked`
 * ends it for good.
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { ErrorCode, LIMITS, RaoError, LINK_VERSION } from "../protocol.js";
import type { GoalChannel, Transport } from "../orchestrator.js";
import type { RaoEvent } from "../protocol.js";
import type { DeviceRecord } from "../devices.js";
import { initiatorHandshake } from "../runtime/noise.mjs";
import { RAO_VERSION } from "../version.js";

export interface RegistryNodeInfo {
  nodeId: string;
  roles: string[];
  online: boolean;
  peer: string;
  capabilities: Record<string, unknown>;
}

export type LinkState = "offline" | "connecting" | "registered" | "live" | "conflict";

export interface LinkStatus {
  state: LinkState;
  endpoint: string | null;
  nodeId: string | null;
  roles: string[];
  /** 0 = no pong yet on this connection */
  lastPongMs: number;
  /** registrations that succeeded since start() */
  connects: number;
  consecutiveConnectFails: number;
  lastError: string;
  /** the server told us another connection took this nodeId over */
  conflict: boolean;
  /** the server revoked this node */
  revoked: boolean;
  serverVersion: string | null;
}

/** a node of the server's directory as the device directory knows devices */
export function registryNodeToRecord(info: RegistryNodeInfo): DeviceRecord {
  const caps = (info.capabilities ?? {}) as Record<string, unknown>;
  const roles = info.roles ?? [];
  return {
    id: info.nodeId,
    host: (caps.host as string) ?? info.peer,
    port: null,
    user: caps.user as string | undefined,
    workspace: caps.workspace as string | undefined,
    transport: "node",
    source: "registry",
    maxConcurrentGoals:
      (caps.maxConcurrentGoals as number | undefined) ?? 2,
    online: info.online,
    execution: {
      executor: roles.includes("execute"),
      initiator: roles.includes("initiate"),
      is_agent: false,
    },
  };
}

interface LinkSession {
  send(plaintext: unknown): Record<string, unknown>;
  recv(frame: Record<string, unknown>): Buffer;
}

interface RouteAck {
  type: "route-ack";
  routeAckId?: string;
  accepted: boolean;
  reason?: string;
  code?: string;
  goalId?: string;
  target?: string;
}

/** what the executor inside the core receives from the server */
export interface ExecutorSink {
  handleFrame(msg: Record<string, unknown>): void;
}

/** one goal's view over the node↔server link (orchestrator-facing) */
export class RegistryChannel implements GoalChannel {
  events: RaoEvent[] = [];
  event_seqs: Array<number | null> = [];
  stderr_text: string[] = [];
  exit_code: number | null = null;
  killed = false;
  closed = false;
  supports_resume = true;
  /** goal_accepted / attached / snapshots recorded for tests/debug */
  inbox: Array<Record<string, unknown>> = [];
  /** the executor node this goal was routed to (set on route-ack) */
  targetId: string | null = null;
  status: string | null = null;

  private waiters: Array<{
    since: number;
    resolve: (v: [RaoEvent | null, number]) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(
    readonly goalId: string,
    private readonly client: NodeLink,
  ) {}

  /** the link feeds routed frames here */
  pushFrame(frame: Record<string, unknown>): void {
    this.inbox.push(frame);
    const type = frame.type as string | undefined;
    if (type === "event") {
      const ev = (frame.event ?? {}) as RaoEvent;
      this.events.push(ev);
      this.event_seqs.push((frame.seq as number | undefined) ?? null);
      const w = this.waiters[0];
      if (w && this.events.length > w.since) {
        clearTimeout(w.timer);
        w.resolve([this.events[w.since]!, w.since + 1]);
        this.waiters.shift();
      }
    } else if (type === "goal_status") {
      this.exit_code = (frame.exit as number) ?? 0;
      this.status = frame.status as string;
    }
  }

  async waitEvent(since: number, timeoutMs: number): Promise<[RaoEvent | null, number]> {
    if (this.events.length > since) {
      return [this.events[since]!, since + 1];
    }
    if (this.closed) return Promise.resolve([null, since]);
    return new Promise((resolve) => {
      const entry = {
        since,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== entry);
          resolve([null, since]);
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  async writeLine(obj: Record<string, unknown>): Promise<boolean> {
    // steer/inject through the server (control plane; waits for receipt)
    return this.client.routeSteer(this.targetId ?? "", this.goalId, obj);
  }

  alive(): boolean {
    return !this.closed && this.exit_code === null && this.client.linkAlive();
  }

  waitExit(timeoutMs: number): Promise<number | null> {
    if (this.exit_code !== null) return Promise.resolve(this.exit_code);
    return new Promise((resolve) => {
      const t = setInterval(() => {
        if (this.exit_code !== null || this.closed) {
          clearInterval(t);
          resolve(this.exit_code);
        }
      }, 100);
      setTimeout(() => {
        clearInterval(t);
        resolve(this.exit_code);
      }, timeoutMs).unref?.();
    });
  }

  kill(): void {
    this.killed = true;
    this.closed = true;
  }

  close(): void {
    this.closed = true;
    this.client.closeChannel(this.goalId);
  }
}

export interface NodeLinkOptions {
  endpoint: string; // "host:port"
  nodeId: string;
  /** the node's static identity (core/credentials.json) and the pinned
   *  server public key (from the join bundle) */
  noiseKey?: {
    priv: string; pub: string; serverPub: string; roles?: string[];
  } | null;
  /** one-time bundle token, sent (encrypted) until the first successful
   *  registration; onEnrolled runs then so the caller can discard it */
  enrollToken?: string | null;
  onEnrolled?: () => void;
  /** what this node tells the directory about itself */
  caps?: Record<string, unknown>;
  /** receives `goal`, `inject`, `status`, `attach` frames (executor role) */
  executor?: ExecutorSink | null;
  /** link liveness: ping every heartbeatMs; a link with no pong for
   *  pongTimeoutMs is dropped and redialed. NOT an idle timeout. */
  heartbeatMs?: number;
  pongTimeoutMs?: number;
  /** called once each time `selfHealFails` consecutive connects fail */
  onUnreachable?: () => Promise<void>;
  selfHealFails?: number;
  /** redial before the encrypted-frame counter reaches this (test seam) */
  sendCounterMax?: number;
  /** redial backoff (§6.3: 0.5 s base, 30 s cap, 0.5–1.0 jitter) */
  backoffBaseMs?: number;
  backoffCapMs?: number;
  replacedBackoffMs?: number;
  /** test seams */
  now?: () => number;
  jitter?: () => number;
}

export class NodeLink {
  readonly nodeId: string;
  readonly endpoint: string;
  private sock: Socket | null = null;
  private live = false;
  private stopped = false;
  private session: LinkSession | null = null;
  private sessionId: string | null = null;
  private serverVersion: string | null = null;
  private readonly channels = new Map<string, RegistryChannel>();
  private readonly routeAckWaiters = new Map<string, (ack: RouteAck) => void>();
  private readonly receiptWaiters = new Map<string, (receipt: Record<string, unknown>) => void>();
  private readonly listWaiters = new Map<string, (nodes: RegistryNodeInfo[] | null) => void>();
  private readonly adminWaiters = new Map<string, (reply: Record<string, unknown>) => void>();
  private backoffMs: number;
  private noiseKey: {
    priv: string; pub: string; serverPub: string;
  } | null;
  private enrollToken: string | null;
  readonly caps: Record<string, unknown>;
  private readonly executor: ExecutorSink | null;
  private readonly onEnrolled: (() => void) | undefined;
  private readonly heartbeatMs: number;
  private readonly pongTimeoutMs: number;
  private lastPongMs = 0;
  private readonly events = new EventEmitter();
  private state: LinkState = "offline";
  private connects = 0;
  private consecutiveConnectFails = 0;
  private lastError = "";
  private sentFrames = 0;
  private readonly sendCounterMax: number;
  private dropLink: ((why: string) => void) | null = null;
  private readonly onUnreachable: (() => Promise<void>) | undefined;
  private readonly selfHealFails: number;
  private readonly backoffBaseMs: number;
  private readonly backoffCapMs: number;
  private readonly replacedBackoffMs: number;
  private readonly now: () => number;
  private readonly jitter: () => number;
  private conflict = false;
  private revoked = false;
  private conflictUntil = 0;
  readonly roles: string[];

  constructor(opts: NodeLinkOptions) {
    this.endpoint = opts.endpoint;
    this.nodeId = opts.nodeId;
    this.noiseKey = opts.noiseKey ?? null;
    this.enrollToken = opts.enrollToken ?? null;
    this.onEnrolled = opts.onEnrolled;
    this.caps = opts.caps ?? {};
    this.executor = opts.executor ?? null;
    this.roles = (opts.noiseKey?.roles as string[] | undefined) ?? ["execute"];
    this.heartbeatMs = opts.heartbeatMs ?? LIMITS.linkHeartbeatMs;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? LIMITS.linkPongTimeoutMs;
    this.onUnreachable = opts.onUnreachable;
    this.selfHealFails = opts.selfHealFails ?? LIMITS.linkSelfHealFails;
    this.sendCounterMax = opts.sendCounterMax ?? LIMITS.linkSendCounterMax;
    this.backoffBaseMs = opts.backoffBaseMs ?? LIMITS.linkBackoffBaseMs;
    this.backoffCapMs = opts.backoffCapMs ?? LIMITS.linkBackoffCapMs;
    this.replacedBackoffMs = opts.replacedBackoffMs ?? LIMITS.replacedBackoffMs;
    this.now = opts.now ?? Date.now;
    this.jitter = opts.jitter ?? Math.random;
    this.backoffMs = this.backoffBaseMs;
  }

  /** true once the server answered `ready` on this link */
  linkAlive(): boolean {
    return this.live && this.sock !== null && !this.sock.destroyed;
  }

  status(): LinkStatus {
    return {
      state: this.state,
      endpoint: this.endpoint,
      nodeId: this.nodeId,
      roles: [...this.roles],
      lastPongMs: this.lastPongMs,
      connects: this.connects,
      consecutiveConnectFails: this.consecutiveConnectFails,
      lastError: this.lastError,
      conflict: this.conflict,
      revoked: this.revoked,
      serverVersion: this.serverVersion,
    };
  }

  /** "state" after each link state change; "nodes" whenever the server
   *  answers a list-nodes */
  on(event: "state", cb: (state: LinkState) => void): this;
  on(event: "nodes", cb: (nodes: RegistryNodeInfo[]) => void): this;
  on(event: "state" | "nodes", cb: (value: never) => void): this {
    this.events.on(event, cb as (...args: unknown[]) => void);
    return this;
  }

  off(event: "state" | "nodes", cb: (value: never) => void): this {
    this.events.off(event, cb as (...args: unknown[]) => void);
    return this;
  }

  private setState(s: LinkState): void {
    if (this.state === s) return;
    this.state = s;
    this.events.emit("state", s);
  }

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    try { this.sock?.destroy(); } catch { /* gone */ }
    this.live = false;
    this.setState("offline");
  }

  /** encrypt with the session keys and count the frame: the Noise nonce is
   *  32 bits, and a reused nonce reuses a keystream, so the link redials long
   *  before the counter can wrap. Every frame on the connection counts. */
  private wrap(obj: Record<string, unknown>): Record<string, unknown> {
    this.sentFrames++;
    if (this.sentFrames >= this.sendCounterMax) {
      this.dropLink?.("frame counter near wrap; redialing");
      throw new RaoError(ErrorCode.TransportLost, "link redialing", true);
    }
    if (!this.session) return obj;
    return this.session.send(obj) as Record<string, unknown>;
  }

  /** send one frame to the server (the executor uses this for events,
   *  receipts, goal_status, goal_accepted, attached…). False when the link
   *  is not up. */
  sendFrame(obj: Record<string, unknown>): boolean {
    if (!this.session || !this.sock || this.sock.destroyed) return false;
    try {
      this.sock.write(JSON.stringify(this.wrap(obj)) + "\n");
      return true;
    } catch {
      this.dropLink?.("link write failed");
      return false;
    }
  }

  private async loop(): Promise<void> {
    while (!this.stopped && !this.revoked) {
      if (this.now() < this.conflictUntil) {
        this.setState("conflict");
        // 10 min backoff, checked in slices so stop() is honoured
        while (!this.stopped && !this.revoked && this.now() < this.conflictUntil) {
          await sleep(Math.min(250, Math.max(1, this.conflictUntil - this.now())));
        }
        continue;
      }
      this.conflict = false;
      this.setState("connecting");
      const connectsBefore = this.connects;
      try {
        await new Promise<void>((resolveLink) => {
          if (!this.noiseKey?.serverPub) {
            this.lastError = "node identity has no server pin; join this node with a bundle";
            resolveLink();
            return;
          }
          const [host, portStr] = this.endpoint.split(":");
          const port = Number(portStr) || 9700;
          // NOTE: no connect({timeout}) — that installs an IDLE timeout and
          // would drop the link during quiet goal phases (AGENTS.md §4.4).
          const sock = connect({ host: host || "127.0.0.1", port }, () => {
            sock.setNoDelay?.(true);
            sock.setKeepAlive?.(true, 10000);
          });
          this.sock = sock;
          this.sentFrames = 0;
          const send = (obj: Record<string, unknown>): void => {
            sock.write(JSON.stringify(this.wrap(obj)) + "\n");
          };
          const rl = createInterface({ input: sock, terminal: false });
          rl.on("error", () => { /* socket error below */ });
          let handshakePending: ReturnType<typeof initiatorHandshake> | null = null;
          let heartbeat: NodeJS.Timeout | null = null;
          let closed = false;
          const fail = (why: string): void => {
            if (closed) return;
            closed = true;
            if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
            if (this.dropLink) this.dropLink = null;
            this.live = false;
            this.session = null;
            this.sessionId = null;
            this.lastError = why;
            try { sock.destroy(); } catch { /* gone */ }
            resolveLink();
          };
          this.dropLink = fail;
          // after registration: confirm, then ping at once and every
          // heartbeatMs. Only whether pongs come back matters — quietness
          // itself never redials.
          const startHeartbeat = (): void => {
            this.lastPongMs = this.now();
            if (heartbeat) clearInterval(heartbeat);
            heartbeat = setInterval(() => {
              if (this.now() - this.lastPongMs > this.pongTimeoutMs) {
                fail(`no pong for ${this.pongTimeoutMs}ms`);
                return;
              }
              try { send({ cmd: "ping" }); } catch { /* fail() already called */ }
            }, this.heartbeatMs);
            heartbeat.unref?.();
            try { send({ cmd: "ping" }); } catch { /* redialing */ }
          };
          sock.on("error", (err) => fail(`socket ${err.message}`));
          sock.on("close", () => fail("connection closed"));
          rl.on("line", (raw) => {
            const line = raw.trim();
            if (!line || closed) return;
            if (handshakePending) {
              let reply: Record<string, unknown>;
              try { reply = JSON.parse(line); } catch { fail("handshake reply not JSON"); return; }
              if (reply.type === "error") {
                fail(`register rejected: ${String(reply.code ?? "")} ${String(reply.message ?? "")}`.trim());
                return;
              }
              let res: { session: LinkSession; payload: Buffer };
              try {
                // the same fake registry answers `register` and `ping` + `list-nodes`
                res = handshakePending.finish(reply) as never;
              } catch (err) {
                fail(`handshake failed: ${(err as Error).message}`);
                return;
              }
              handshakePending = null;
              let payload: Record<string, unknown>;
              try {
                payload = JSON.parse(res.payload.toString("utf8")) as Record<string, unknown>;
              } catch {
                fail("handshake payload not JSON");
                return;
              }
              if (payload.nodeId !== this.nodeId) {
                fail("handshake payload is for another nodeId");
                return;
              }
              this.session = res.session;
              this.sessionId = typeof payload.session === "string" ? payload.session : null;
              this.serverVersion = typeof payload.serverVersion === "string" ? payload.serverVersion : null;
              // the server's enrollment record is authoritative
              if (Array.isArray(payload.roles) && payload.roles.length) {
                this.roles.splice(0, this.roles.length, ...(payload.roles as string[]));
              }
              this.markRegistered();
              try {
                // the first encrypted frame: the server marks us online and
                // tells the previous connection it was replaced
                send({ cmd: "confirm", session: this.sessionId });
              } catch { /* fail() already ran */ }
              this.onEnrolled?.();
              this.enrollToken = null;
              startHeartbeat();
              return;
            }
            let msg: Record<string, unknown>;
            if (this.session) {
              let frame: Record<string, unknown>;
              try { frame = JSON.parse(line); } catch { return; }
              try {
                msg = JSON.parse(this.session.recv(frame).toString("utf8")) as Record<string, unknown>;
              } catch {
                fail("noise frame rejected"); // tamper/replay: fail-closed
                return;
              }
            } else {
              try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
            }
            this.dispatchInbound(msg, fail, send);
          });
          // outbound register: always Noise_IK v2 (rao-link/2)
          if (!this.noiseKey) {
            fail("no node identity (join this node first)");
            return;
          }
          const payload: Record<string, unknown> = {
            roles: [...this.roles],
            caps: this.caps,
            version: RAO_VERSION,
          };
          if (this.enrollToken) payload.enroll = { token: this.enrollToken };
          try {
            const init = initiatorHandshake(
              {
                priv: Buffer.from(this.noiseKey.priv, "base64"),
                pub: Buffer.from(this.noiseKey.pub, "base64"),
              },
              Buffer.from(this.noiseKey.serverPub, "base64"),
              `rao-node-link|v2|${this.nodeId}`,
              Buffer.from(JSON.stringify(payload), "utf8"),
            );
            handshakePending = init;
            send({
              cmd: "register", link: LINK_VERSION, nodeId: this.nodeId,
              sec: "noise-ik-v2", e: init.frame.e, s: init.frame.s, pl: init.frame.pl,
              version: this.serverVersion ?? undefined,
            });
          } catch (err) {
            fail(`register failed: ${(err as Error).message}`);
          }
        });
      } catch (err) {
        this.lastError = String((err as Error)?.message ?? err);
      }
      if (this.stopped) break;
      if (this.revoked) break;
      if (this.now() < this.conflictUntil) continue; // conflict wait at top
      if (this.connects > connectsBefore) {
        this.backoffMs = this.backoffBaseMs;
      } else {
        this.consecutiveConnectFails++;
        this.lastError ||= "could not register";
        if (this.onUnreachable && this.consecutiveConnectFails >= this.selfHealFails) {
          this.consecutiveConnectFails = 0;
          try { await this.onUnreachable(); } catch { /* the hook decides */ }
        }
        const base = this.backoffMs;
        const wait = base * (0.5 + 0.5 * this.jitter());
        await sleep(wait);
        this.backoffMs = Math.min(this.backoffMs * 2, this.backoffCapMs);
      }
    }
    this.setState("offline");
  }

  private markRegistered(): void {
    this.connects++;
    this.consecutiveConnectFails = 0;
    this.lastError = "";
    this.backoffMs = this.backoffBaseMs;
    this.setState("registered");
  }

  private dispatchInbound(
    msg: Record<string, unknown>,
    fail: (why: string) => void,
    send: (obj: Record<string, unknown>) => void,
  ): void {
    const type = msg.type as string | undefined;
    if (type === "ready") {
      // confirmed on the server: the link is online (and took the nodeId over)
      this.live = true;
      this.lastPongMs = this.now();
      this.setState("live");
      return;
    }
    if (type === "replaced") {
      // another connection presented this nodeId and confirmed: stay away
      // for 10 minutes instead of kicking it back
      this.conflict = true;
      this.conflictUntil = this.now() + this.replacedBackoffMs;
      fail(`${ErrorCode.ConnectionReplaced}: another connection with nodeId ${this.nodeId} took over`);
      return;
    }
    if (type === "revoked") {
      this.revoked = true;
      fail(`${ErrorCode.NodeRevoked}: node ${this.nodeId} was revoked on the server`);
      return;
    }
    if (type === "pong") {
      this.lastPongMs = this.now();
      if (!this.live) {
        this.live = true;
        this.setState("live");
      }
      return;
    }
    if (msg.cmd === "ping") {
      // server heartbeat: answer at once
      try { send({ cmd: "pong", ts: this.now() }); } catch { /* fail() ran */ }
      return;
    }
    if (msg.cmd === "goal" || msg.cmd === "inject" || msg.cmd === "status" || msg.cmd === "attach") {
      this.executor?.handleFrame(msg);
      return;
    }
    if (type === "error" && !msg.goalId) {
      fail(`register rejected: ${String(msg.code ?? "")} ${String(msg.message ?? "")}`.trim());
      return;
    }
    if (type === "admin-reply") {
      const id = typeof msg.adminReqId === "string" ? msg.adminReqId : undefined;
      const w = id ? this.adminWaiters.get(id) : undefined;
      if (w) {
        this.adminWaiters.delete(id!);
        w(msg);
      }
      return;
    }
    if (type === "route-ack") {
      const id = msg.routeAckId as string | undefined;
      const w = id ? this.routeAckWaiters.get(id) : undefined;
      if (w) {
        this.routeAckWaiters.delete(id!);
        w(msg as unknown as RouteAck);
      }
      return;
    }
    if (type === "node-list") {
      const id = msg.routeAckId as string | undefined;
      const nodes = (msg.nodes ?? []) as RegistryNodeInfo[];
      const w = id ? this.listWaiters.get(id) : undefined;
      if (w) {
        this.listWaiters.delete(id!);
        w(nodes);
      }
      this.events.emit("nodes", nodes);
      return;
    }
    if (type === "receipt") {
      const ack = msg.ack as string | undefined;
      const w = ack ? this.receiptWaiters.get(ack) : undefined;
      if (w) {
        this.receiptWaiters.delete(ack!);
        w(msg);
      }
      // fall through: receipts also reach the goal channel below
    }
    const gid = msg.goalId as string | undefined;
    if (gid) {
      const ch = this.channels.get(gid);
      if (ch) ch.pushFrame(msg);
    }
  }

  private requireLink(): void {
    if (!this.linkAlive()) {
      throw new RaoError(ErrorCode.TransportLost, "node link down", true);
    }
  }

  private async request(
    frame: Record<string, unknown>,
    routeAckId: string,
    timeoutMs: number,
  ): Promise<RouteAck> {
    this.requireLink();
    return new Promise<RouteAck>((resolve) => {
      this.routeAckWaiters.set(routeAckId, resolve);
      setTimeout(() => {
        if (this.routeAckWaiters.delete(routeAckId)) {
          resolve({
            type: "route-ack", routeAckId, accepted: false,
            reason: "server reply timeout", code: ErrorCode.RpcTimeout,
          });
        }
      }, timeoutMs).unref?.();
      try {
        this.sock!.write(JSON.stringify(this.wrap(frame)) + "\n");
      } catch {
        this.routeAckWaiters.delete(routeAckId);
        resolve({
          type: "route-ack", routeAckId, accepted: false,
          reason: "node link write failed", code: ErrorCode.TransportLost,
        });
      }
    });
  }

  /* -- routing API --------------------------------------------------------- */

  openChannel(goalId: string): RegistryChannel {
    let ch = this.channels.get(goalId);
    if (!ch) {
      ch = new RegistryChannel(goalId, this);
      this.channels.set(goalId, ch);
    }
    return ch;
  }

  closeChannel(goalId: string): void {
    this.channels.delete(goalId);
  }

  async routeGoal(
    target: string,
    goal: unknown,
    goalId: string,
    timeoutMs = 10_000,
  ): Promise<RouteAck> {
    const routeAckId = `rg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // the server adds initiatorId / provenance / hopBudget; the envelope
    // already carries a hopBudget cap
    const envelope = {
      ...(goal as Record<string, unknown>),
      hopBudget: (goal as Record<string, unknown>).hopBudget ?? 2,
    };
    const ack = await this.request({
      cmd: "route-goal", target, goal: envelope, routeAckId,
    }, routeAckId, timeoutMs);
    const ch = this.channels.get(goalId);
    if (ch && ack.accepted) ch.targetId = target;
    return ack;
  }

  async routeSteer(
    target: string,
    goalId: string,
    payload: Record<string, unknown>,
    waitAckMs = 10_000,
  ): Promise<boolean> {
    const ack = String(payload.ack ?? `ack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const routeAckId = `rs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ackPromise = new Promise<Record<string, unknown> | null>((resolve) => {
      this.receiptWaiters.set(ack, resolve);
      setTimeout(() => {
        if (this.receiptWaiters.delete(ack)) resolve(null);
      }, waitAckMs).unref?.();
    });
    const routeAck = await this.request({
      cmd: "route-steer", target, goalId, payload: { ...payload, ack }, ack,
      routeAckId,
    }, routeAckId, waitAckMs);
    if (!routeAck.accepted) return false;
    const receipt = await ackPromise;
    return receipt?.queued === "delivered" || receipt?.queued === "pending";
  }

  async routeCancel(
    target: string,
    goalId: string,
    reason: string,
    waitAckMs = 10_000,
  ): Promise<boolean> {
    const ack = String(`ack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const routeAckId = `rc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ackPromise = new Promise<Record<string, unknown> | null>((resolve) => {
      this.receiptWaiters.set(ack, resolve);
      setTimeout(() => {
        if (this.receiptWaiters.delete(ack)) resolve(null);
      }, waitAckMs).unref?.();
    });
    const routeAck = await this.request({
      cmd: "route-cancel", target, goalId, reason, ack, routeAckId,
    }, routeAckId, waitAckMs);
    if (!routeAck.accepted) return false;
    const receipt = await ackPromise;
    return receipt?.queued === "delivered" || receipt?.queued === "pending";
  }

  async routeStatus(
    target: string,
    goalId: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown> | null> {
    const ch = this.channels.get(goalId);
    const before = ch ? ch.inbox.length : 0;
    const routeAckId = `rst-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ack = await this.request({
      cmd: "route-status", target, goalId, routeAckId,
    }, routeAckId, timeoutMs);
    if (!ack.accepted) return null;
    // the goal_snapshot arrives via the channel inbox
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (ch) {
        const snap = ch.inbox
          .slice(before)
          .find((m) => m.type === "goal_snapshot");
        if (snap) return snap;
      }
      await sleep(50);
    }
    return null;
  }

  async routeAttach(target: string, goalId: string, timeoutMs = 15_000): Promise<void> {
    const routeAckId = `ra-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ack = await this.request({
      cmd: "route-attach", target, goalId, routeAckId,
    }, routeAckId, timeoutMs);
    if (!ack.accepted) {
      throw new RaoError(
        (ack.code ?? ErrorCode.GoalNotFound) as never,
        `attach denied: ${ack.reason ?? "unknown"}`, true,
      );
    }
  }

  /** an admin frame (DESIGN-V2 §6.5): only the server accepts it from a
   *  node holding the admin role, and the reply is a single admin-reply. */
  async adminCall(
    op: string,
    params: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }> {
    if (!this.linkAlive()) {
      return { ok: false, error: { code: ErrorCode.TransportLost, message: "node link down" } };
    }
    const adminReqId = `adm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      this.adminWaiters.set(adminReqId, (reply) => {
        if (reply.ok) resolve({ ok: true, data: reply.data });
        else resolve({ ok: false, error: (reply.error ?? {}) as { code?: string; message?: string } });
      });
      setTimeout(() => {
        if (this.adminWaiters.delete(adminReqId)) {
          resolve({ ok: false, error: { code: ErrorCode.RpcTimeout, message: "admin reply timeout" } });
        }
      }, timeoutMs).unref?.();
      if (!this.sendFrame({ cmd: "admin", op, params, adminReqId })) {
        this.adminWaiters.delete(adminReqId);
        resolve({ ok: false, error: { code: ErrorCode.TransportLost, message: "node link down" } });
      }
    });
  }

  /** the server's directory, or null when no answer arrived in time (the
   *  caller must not mistake that for an empty directory) */
  async listNodes(timeoutMs = 8_000): Promise<RegistryNodeInfo[] | null> {
    this.requireLink();
    const routeAckId = `ln-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise<RegistryNodeInfo[] | null>((resolve) => {
      this.listWaiters.set(routeAckId, (nodes) => resolve(nodes));
      setTimeout(() => {
        if (this.listWaiters.delete(routeAckId)) resolve(null);
      }, timeoutMs).unref?.();
      try {
        this.sock!.write(JSON.stringify(this.wrap({ cmd: "list-nodes", routeAckId })) + "\n");
      } catch {
        this.listWaiters.delete(routeAckId);
        resolve(null);
      }
    });
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------------ *
 * RegistryTransport: rides the node's own link (initiate side of the core).
 * ------------------------------------------------------------------------ */
export class RegistryTransport implements Transport {
  constructor(private readonly client: NodeLink) {}

  async openSession(
    goalId: string,
    device: DeviceRecord,
    goal: import("../protocol.js").DispatchedGoal,
  ): Promise<GoalChannel> {
    const ch = this.client.openChannel(goalId);
    const ack = await this.client.routeGoal(device.id, goal, goalId);
    if (!ack.accepted) {
      this.client.closeChannel(goalId);
      throw new RaoError(
        (ack.code ?? ErrorCode.NodeOffline) as never,
        `route denied: ${ack.reason ?? "unknown"}`,
      );
    }
    return ch;
  }

  async openResumeSession(goalId: string, device: DeviceRecord): Promise<GoalChannel> {
    const ch = this.client.openChannel(goalId);
    await this.client.routeAttach(device.id, goalId);
    return ch;
  }

  async steer(
    device: DeviceRecord,
    goalId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (payload.type === "cancel") {
      return this.client.routeCancel(device.id, goalId, String(payload.reason ?? "user requested"));
    }
    return this.client.routeSteer(device.id, goalId, payload);
  }

  async goalEvents(
    device: DeviceRecord,
    goalId: string,
  ): Promise<import("../protocol.js").RaoEvent[] | null> {
    const snap = await this.client.routeStatus(device.id, goalId);
    if (snap && snap.type === "goal_snapshot") {
      return (snap.events ?? []) as import("../protocol.js").RaoEvent[];
    }
    return null;
  }
}
