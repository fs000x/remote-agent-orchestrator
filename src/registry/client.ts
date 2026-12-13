/**
 * INITIATOR 侧 Registry 客户端（拨出）+ RegistryTransport。
 *
 * 职责：维持到 Registry 的节点链接（拨出、断线重连、可选 Noise_IK）、
 * 发送 route-* 命令、把路由回来的事件/回执/快照按 goalId 分发到各
 * RegistryChannel。本机的宿主 Agent 通过 rao mcp 使用它派发 goal。
 *
 * 角色位：本机以配对登记的角色注册（roles 来自 node-key.json，
 * 服务端权威校验）。INITIATOR 角色必须来自配对。
 *
 * 链路存活（v1.1.9）：注册后立即 ping，之后每 15s 一次；超过 pongTimeout
 * 没有 pong 就重拨。linkAlive() 在第一个 pong 之后才为真——v1.1.9 的
 * registry 把「已注册但没发过数据帧」的连接视为待确认，不路由、不替换旧链路。
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { ErrorCode, RaoError } from "../protocol.js";
import type { GoalChannel } from "../orchestrator.js";
import type { RaoEvent } from "../protocol.js";
import {
  initiatorHandshake,
} from "../runtime/noise.mjs";

export interface RegistryNodeInfo {
  nodeId: string;
  roles: string[];
  online: boolean;
  peer: string;
  capabilities: Record<string, unknown>;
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

/** one goal's view over the initiator↔registry link (orchestrator-facing) */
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
    private readonly client: RegistryClient,
  ) {}

  /** registry client feeds routed frames here */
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
    // steer/inject through the registry (control-plane; waits for receipt)
    return this.client.routeSteer(this.targetId ?? "", this.goalId, obj);
  }

  /** the executor node this goal was routed to (set on route-ack) */
  targetId: string | null = null;

  alive(): boolean {
    return !this.closed && this.exit_code === null &&
      this.client.linkAlive();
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
      }, timeoutMs);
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

export class RegistryClient {
  readonly nodeId: string;
  readonly endpoint: string;
  readonly token: string;
  private sock: Socket | null = null;
  private connected = false;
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
  } | null = null;
  private readonly heartbeatMs: number;
  private readonly pongTimeoutMs: number;
  /** last pong received on the current link (reset on every reconnect) */
  private lastPongMs = 0;

  constructor(opts: {
    endpoint: string;           // "host:port"
    nodeId: string;
    token: string;
    /** paired identity (node-key.json); required for the initiate role */
    noiseKey?: {
      priv: string; pub: string; masterPub: string;
      roles?: string[];
    } | null;
    /** link liveness (v1.1.9): ping every heartbeatMs; a link with no pong for
     *  pongTimeoutMs is dropped and redialed. NOT an idle timeout — a quiet
     *  link that answers pings is never closed (AGENTS.md §4.4). */
    heartbeatMs?: number;
    pongTimeoutMs?: number;
  }) {
    this.endpoint = opts.endpoint;
    this.nodeId = opts.nodeId;
    this.token = opts.token;
    this.noiseKey = opts.noiseKey ?? null;
    // 最小权限默认：角色以配对登记为准（服务端权威）；缺 roles 时
    // 不能默认索要 initiate
    this.roles = (opts.noiseKey?.roles as string[] | undefined) ?? ["execute"];
    this.heartbeatMs = opts.heartbeatMs ?? 15_000;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? 45_000;
  }

  readonly roles: string[];

  /** true once the registry has answered on this link (first pong): until then
   *  the server treats the connection as registered-but-unconfirmed, so it is
   *  not routable and would be replaced by the node's previous link. */
  linkAlive(): boolean {
    return this.connected && this.sock !== null && !this.sock!.destroyed;
  }

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    try { this.sock?.destroy(); } catch { /* gone */ }
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await new Promise<void>((resolveLink) => {
          const [host, portStr] = this.endpoint.split(":");
          const port = Number(portStr) || 9700;
          const sock = connect({ host: host || "127.0.0.1", port }, () => {
            sock.setNoDelay?.(true);
            // 内核保活：对端整机消失（拔线/崩溃）时不会留下半开连接
            sock.setKeepAlive?.(true, 10000);
          });
          this.sock = sock;
          const send = (obj: Record<string, unknown>): void => {
            const wire = this.session ? this.session.send(obj) : obj;
            sock.write(JSON.stringify(wire) + "\n");
          };
          const rl = createInterface({ input: sock, terminal: false });
          rl.on("error", () => { /* socket error below */ });
          let registered = false;
          let pendingHandshake: ReturnType<typeof initiatorHandshake> | null = null;
          let heartbeat: NodeJS.Timeout | null = null;
          const fail = (): void => {
            if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
            this.connected = false;
            this.session = null;
            try { sock.destroy(); } catch { /* gone */ }
            resolveLink();
          };
          // 注册后立即 ping：在 v1.1.9 registry 上，第一帧合法数据帧才让这条
          // 连接成为在线链路（confirm）；之后每 heartbeatMs 一次。只认 pong
          // 是否回来——安静本身不触发重连。
          const startHeartbeat = (): void => {
            this.lastPongMs = Date.now();
            if (heartbeat) clearInterval(heartbeat);
            heartbeat = setInterval(() => {
              if (Date.now() - this.lastPongMs > this.pongTimeoutMs) {
                console.error(
                  `[registry-client] no pong for ${this.pongTimeoutMs}ms; redialing`);
                fail();
                return;
              }
              send({ cmd: "ping" });
            }, this.heartbeatMs);
            heartbeat.unref?.();
            send({ cmd: "ping" });
          };
          sock.on("error", (err) => { console.error(`[registry-client] sock error: ${err.message}`); fail(); });
          sock.on("close", () => fail());
          rl.on("line", (raw) => {
            const line = raw.trim();
            if (!line) return;
            if (pendingHandshake) {
              let reply: Record<string, unknown>;
              try { reply = JSON.parse(line); } catch { return; }
              if (reply.type === "error") {
                // 透出服务端拒绝原因（roles/身份），不要包装成握手解析错误
                console.error(`[registry-client] register rejected: ${String(reply.message ?? "")}`);
                fail();
                return;
              }
              try {
                const res = pendingHandshake.finish(reply);
                this.session = res.session;
                pendingHandshake = null;
                registered = true;
                this.backoffMs = 500;
                startHeartbeat(); // connected flips on the first pong
              } catch (err) {
                console.error(`[registry-client] handshake failed: ${(err as Error).message}; reply=${JSON.stringify(reply).slice(0, 160)}`);
                fail();
              }
              return;
            }
            if (this.session) {
              let frame: Record<string, unknown>;
              try { frame = JSON.parse(line); } catch { return; }
              let msg: Record<string, unknown>;
              try {
                msg = JSON.parse(this.session.recv(frame).toString("utf8"));
              } catch {
                fail(); // tamper/replay: fail-closed
                return;
              }
              this.dispatchInbound(msg);
              return;
            }
            if (!registered) {
              // registered reply (plain flow start)
              let reg: Record<string, unknown>;
              try { reg = JSON.parse(line); } catch { return; }
              if (reg.type !== "registered") {
                console.error(`[registry-client] register rejected: ${JSON.stringify(reg).slice(0, 160)}`);
                fail();
                return;
              }
              registered = true;
              this.backoffMs = 500;
              startHeartbeat(); // connected flips on the first pong
              return;
            }
            this.dispatchInbound(JSON.parse(line) as Record<string, unknown>);
          });
          // outbound register (noise when a paired identity exists)
          if (this.noiseKey && !this.noiseKey.masterPub) {
            console.error(
              "[registry-client] node-key.json has no masterPub; re-pair this node",
            );
            fail();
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
            pendingHandshake = init;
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
        console.error(`[registry-client] loop error:`, err);
      }
      if (this.stopped) break;
      await new Promise((r) => setTimeout(r, this.backoffMs));
      this.backoffMs = Math.min(this.backoffMs * 2, 15_000);
    }
  }

  private dispatchInbound(msg: Record<string, unknown>): void {
    const type = msg.type as string | undefined;
    if (type === "pong") {
      // the registry answered on this link: it is live (and was confirmed)
      this.lastPongMs = Date.now();
      this.connected = true;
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
      const w = id ? this.listWaiters.get(id) : undefined;
      if (w) {
        this.listWaiters.delete(id!);
        w((msg.nodes ?? []) as RegistryNodeInfo[]);
      }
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
      throw new RaoError(
        ErrorCode.TransportLost, "registry link down", true);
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
            reason: "registry reply timeout", code: ErrorCode.RpcTimeout,
          });
        }
      }, timeoutMs);
      try {
        const wire = this.session ? this.session.send(frame) : frame;
        this.sock!.write(JSON.stringify(wire) + "\n");
      } catch {
        this.routeAckWaiters.delete(routeAckId);
        resolve({
          type: "route-ack", routeAckId, accepted: false,
          reason: "registry link write failed", code: ErrorCode.TransportLost,
        });
      }
    });
    return p;
  }

  /* -- routing API used by RegistryTransport ------------------------------ */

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
      }, waitAckMs);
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
        `registry attach denied: ${ack.reason ?? "unknown"}`, true,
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
      }, timeoutMs);
      try {
        const wire = this.session
          ? this.session.send({ cmd: "list-nodes", routeAckId })
          : { cmd: "list-nodes", routeAckId };
        this.sock!.write(JSON.stringify(wire) + "\n");
      } catch {
        this.listWaiters.delete(routeAckId);
        resolve([]);
      }
    });
    return p;
  }
}
