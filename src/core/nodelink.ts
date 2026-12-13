/**
 * NodeLink — the node's one outbound link to the rao server, in the core.
 *
 * One link implementation for every node type: a machine has one node identity
 * and one link. It is the v1 RegistryClient moved under core/ and given
 * status()/state events for the local API. (The v1 SSH daemon still runs its
 * own link loop in src/runtime/rda_daemon.mjs — the runtime is zero-dep and
 * cannot import TypeScript; the two must behave the same. It goes away with
 * the SSH transport in P2, when the executor moves into the core.)
 *
 * Field lessons carried over unchanged (AGENTS.md §4.4): connect() without an
 * idle timeout, a one-shot connect guard, setNoDelay after connect, kernel
 * keepalive. A link is never closed for being quiet.
 *
 * Liveness (DESIGN-V2 §6.3): kernel keepalive, an application ping right after
 * registration and then every 15 s with a 45 s pong deadline, redial with
 * backoff, a self-heal hook after repeated failed connects, and a redial long
 * before the 32-bit frame counter can wrap.
 *
 * Wire: the v1 registry wire (`noise-ik-v1` register). rao-link/2 changes the
 * registration inside this class; everything above dispatchInbound stays.
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { ErrorCode, LIMITS, RaoError } from "../protocol.js";
import type { GoalChannel } from "../orchestrator.js";
import type { RaoEvent } from "../protocol.js";
import type { DeviceRecord } from "../devices.js";
import { initiatorHandshake } from "../runtime/noise.mjs";

export interface RegistryNodeInfo {
  nodeId: string;
  roles: string[];
  online: boolean;
  peer: string;
  capabilities: Record<string, unknown>;
}

/** a node of the server's directory as the device registry knows devices
 *  (merged into the directory by whoever holds the link) */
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

export type LinkState = "offline" | "connecting" | "registered" | "live";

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

  status: string | null = null;

  async waitEvent(
    since: number,
    timeoutMs: number,
  ): Promise<[RaoEvent | null, number]> {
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
    // steer/inject through the server (control-plane; waits for receipt)
    return this.client.routeSteer(this.targetId ?? "", this.goalId, obj);
  }

  /** the executor node this goal was routed to (set on route-ack) */
  targetId: string | null = null;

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
  endpoint: string;           // "host:port"
  nodeId: string;
  /** v1 wire: the enrollment token shown at registration */
  token: string;
  /** paired identity; required for the initiate role */
  noiseKey?: {
    priv: string; pub: string; masterPub: string;
    roles?: string[];
  } | null;
  /** link liveness: ping every heartbeatMs; a link with no pong for
   *  pongTimeoutMs is dropped and redialed. NOT an idle timeout — a quiet
   *  link that answers pings is never closed (AGENTS.md §4.4). */
  heartbeatMs?: number;
  pongTimeoutMs?: number;
  /** called once each time `selfHealFails` consecutive connects fail. The
   *  core probes the server from a child process and, when a service manages
   *  it, exits 75 so the service manager starts a fresh process. */
  onUnreachable?: () => Promise<void>;
  selfHealFails?: number;
  /** redial before the encrypted-frame counter reaches this (test seam) */
  sendCounterMax?: number;
}

export class NodeLink {
  readonly nodeId: string;
  readonly endpoint: string;
  readonly token: string;
  private sock: Socket | null = null;
  /** registered on this connection */
  private registered = false;
  /** the server answered on this connection (first pong) */
  private live = false;
  private stopped = false;
  private session: {
    send(plaintext: unknown): Record<string, unknown>;
    recv(frame: Record<string, unknown>): Buffer;
  } | null = null;
  private readonly channels = new Map<string, RegistryChannel>();
  private readonly routeAckWaiters = new Map<
    string, (ack: RouteAck) => void
  >();
  private readonly receiptWaiters = new Map<
    string, (receipt: Record<string, unknown>) => void
  >();
  private readonly listWaiters = new Map<
    string, (nodes: RegistryNodeInfo[]) => void
  >();
  private backoffMs = 500;
  private noiseKey: {
    priv: string; pub: string; masterPub: string;
  } | null;
  private readonly heartbeatMs: number;
  private readonly pongTimeoutMs: number;
  /** last pong received on the current link (reset on every reconnect) */
  private lastPongMs = 0;
  private readonly events = new EventEmitter();
  private state: LinkState = "offline";
  private connects = 0;
  private consecutiveConnectFails = 0;
  private lastError = "";
  /** encrypted frames sent since this connection's handshake */
  private sentFrames = 0;
  private readonly sendCounterMax: number;
  /** ends the current connection attempt (set per attempt) */
  private dropLink: ((why: string) => void) | null = null;
  private readonly onUnreachable: (() => Promise<void>) | undefined;
  private readonly selfHealFails: number;

  constructor(opts: NodeLinkOptions) {
    this.endpoint = opts.endpoint;
    this.nodeId = opts.nodeId;
    this.token = opts.token;
    this.noiseKey = opts.noiseKey ?? null;
    // 最小权限默认：角色以配对登记为准（服务端权威）；缺 roles 时
    // 不能默认索要 initiate
    this.roles = (opts.noiseKey?.roles as string[] | undefined) ?? ["execute"];
    this.heartbeatMs = opts.heartbeatMs ?? LIMITS.linkHeartbeatMs;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? LIMITS.linkPongTimeoutMs;
    this.onUnreachable = opts.onUnreachable;
    this.selfHealFails = opts.selfHealFails ?? LIMITS.linkSelfHealFails;
    this.sendCounterMax = opts.sendCounterMax ?? LIMITS.linkSendCounterMax;
  }

  readonly roles: string[];

  /** true once the server has answered on this link: until then the server
   *  treats the connection as registered-but-unconfirmed, so it is not
   *  routable and would be replaced by the node's previous link. */
  linkAlive(): boolean {
    return this.live && this.sock !== null && !this.sock!.destroyed;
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
    this.registered = false;
    this.setState("offline");
  }

  /** encrypt with the session keys and count the frame: the Noise nonce is
   *  32 bits, and a reused nonce reuses a keystream, so the link redials long
   *  before the counter can wrap. Every frame on the connection counts, plain
   *  or encrypted — one counter, one rule. */
  private wrap(obj: Record<string, unknown>): Record<string, unknown> {
    this.sentFrames++;
    if (this.sentFrames >= this.sendCounterMax) {
      this.dropLink?.("frame counter near wrap; redialing");
      throw new RaoError(ErrorCode.TransportLost, "link redialing", true);
    }
    if (!this.session) return obj;
    return this.session.send(obj) as Record<string, unknown>;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      this.setState("connecting");
      const connectsBefore = this.connects;
      try {
        await new Promise<void>((resolveLink) => {
          const [host, portStr] = this.endpoint.split(":");
          const port = Number(portStr) || 9700;
          // NOTE: no connect({timeout}) — that installs an IDLE timeout and
          // would drop the link during quiet goal phases (AGENTS.md §4.4).
          const sock = connect({ host: host || "127.0.0.1", port }, () => {
            sock.setNoDelay?.(true);
            // 内核保活：对端整机消失（拔线/崩溃）时不会留下半开连接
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
            this.registered = false;
            this.live = false;
            this.session = null;
            this.lastError = why;
            try { sock.destroy(); } catch { /* gone */ }
            resolveLink();
          };
          this.dropLink = fail;
          // 注册后立刻 ping：在 v1.1.9 registry 上，第一帧合法数据帧才让这条
          // 连接成为在线链路（confirm）；之后每 heartbeatMs 一次。只认 pong
          // 是否回来——安静本身不触发重连。
          const startHeartbeat = (): void => {
            this.lastPongMs = Date.now();
            if (heartbeat) clearInterval(heartbeat);
            heartbeat = setInterval(() => {
              if (Date.now() - this.lastPongMs > this.pongTimeoutMs) {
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
              try { reply = JSON.parse(line); } catch { return; }
              if (reply.type === "error") {
                // 透出服务端拒绝原因（roles/身份），不要包装成握手解析错误
                fail(`register rejected: ${String(reply.message ?? reply.code ?? "")}`);
                return;
              }
              try {
                const res = handshakePending.finish(reply);
                this.session = res.session;
                handshakePending = null;
              } catch (err) {
                fail(`handshake failed: ${(err as Error).message}`);
                return;
              }
              this.markRegistered(reply.roles);
              startHeartbeat();
              return;
            }
            if (this.session) {
              let frame: Record<string, unknown>;
              try { frame = JSON.parse(line); } catch { return; }
              let msg: Record<string, unknown>;
              try {
                msg = JSON.parse(this.session.recv(frame).toString("utf8"));
              } catch {
                fail("noise frame rejected"); // tamper/replay: fail-closed
                return;
              }
              this.dispatchInbound(msg);
              return;
            }
            let msg: Record<string, unknown>;
            try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
            if (!this.registered) {
              if (msg.type !== "registered") {
                fail(`register rejected: ${JSON.stringify(msg).slice(0, 160)}`);
                return;
              }
              this.markRegistered(msg.roles);
              startHeartbeat();
              return;
            }
            this.dispatchInbound(msg);
          });
          // outbound register (noise when a paired identity exists)
          if (this.noiseKey && !this.noiseKey.masterPub) {
            fail("paired identity has no server pin; re-pair this node");
            return;
          }
          if (this.noiseKey) {
            const init = initiatorHandshake(
              {
                priv: Buffer.from(this.noiseKey.priv, "base64"),
                pub: Buffer.from(this.noiseKey.pub, "base64"),
              },
              Buffer.from(this.noiseKey.masterPub, "base64"),
              `rao-node-link|v1|${this.nodeId}`,
              Buffer.from(JSON.stringify({ kind: "initiator" }), "utf8"),
            );
            handshakePending = init;
            send({
              cmd: "register", nodeId: this.nodeId, token: this.token,
              roles: this.roles, sec: "noise-ik-v1",
              e: init.frame.e, s: init.frame.s, pl: init.frame.pl,
            });
          } else {
            send({
              cmd: "register", nodeId: this.nodeId, token: this.token,
              roles: this.roles,
            });
          }
        });
      } catch (err) {
        this.lastError = String((err as Error)?.message ?? err);
      }
      if (this.stopped) break;
      if (this.connects > connectsBefore) {
        // the link was up and is now gone: an ordinary redial, no self-heal
        this.backoffMs = 500;
      } else {
        this.consecutiveConnectFails++;
        this.lastError ||= "could not register";
        if (this.onUnreachable && this.consecutiveConnectFails >= this.selfHealFails) {
          this.consecutiveConnectFails = 0; // avoid probing on every round
          try { await this.onUnreachable(); } catch { /* the hook decides */ }
        }
        await new Promise((r) => setTimeout(r, this.backoffMs));
        this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
      }
    }
    this.setState("offline");
  }

  private markRegistered(roles: unknown): void {
    this.registered = true;
    this.connects++;
    this.consecutiveConnectFails = 0;
    this.lastError = "";
    this.backoffMs = 500;
    // the server's enrollment record is authoritative
    if (Array.isArray(roles) && roles.length) {
      this.roles.splice(0, this.roles.length, ...(roles as string[]));
    }
    this.setState("registered");
  }

  private dispatchInbound(msg: Record<string, unknown>): void {
    const type = msg.type as string | undefined;
    if (type === "pong") {
      // the server answered on this link: it is live (and was confirmed)
      this.lastPongMs = Date.now();
      this.live = true;
      this.setState("live");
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
    const p = new Promise<RouteAck>((resolve) => {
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
    return p;
  }

  /* -- routing API used by the link transport ------------------------------ */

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
    // envelope: initiator identity + provenance + hop budget (per protocol)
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
      await new Promise((r) => setTimeout(r, 50));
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

  async listNodes(timeoutMs = 8_000): Promise<RegistryNodeInfo[]> {
    this.requireLink();
    const routeAckId = `ln-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const p = new Promise<RegistryNodeInfo[]>((resolve) => {
      this.listWaiters.set(routeAckId, resolve);
      setTimeout(() => {
        if (this.listWaiters.delete(routeAckId)) resolve([]);
      }, timeoutMs).unref?.();
      try {
        this.sock!.write(JSON.stringify(this.wrap({ cmd: "list-nodes", routeAckId })) + "\n");
      } catch {
        this.listWaiters.delete(routeAckId);
        resolve([]);
      }
    });
    return p;
  }
}
