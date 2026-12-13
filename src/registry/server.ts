/**
 * rao registry — 注册路由服务端（扁平模式核心组件，v1.1）。
 *
 * 职责（且仅此四项）：
 *   ① 节点目录：nodeId → 连接/角色/公钥；在线状态
 *   ② 路由：INITIATOR 的 route-goal/steer/cancel/status/attach 转发到
 *      EXECUTOR，事件/回执/goal_status 按 goal 台账路由回发起节点
 *   ③ 授权强制：initiate 角色必须来自配对登记（纯 token 注册只给 execute）；
 *      全员可达（无成对 ACL）
 *   ④ goal 台账（内存）：goalId → {initiatorId, targetId, state}
 *
 * 明文边界（v1 已拍板）：Registry 可见 goal 明文，不持久化；不持有设备
 * 密码；不持有任何私钥。角色/组件命名见 AGENTS.md（冻结，不得另造）。
 *
 * Wire（JSON lines；兼容既有节点模式帧）：
 *   节点 → 服务端:
 *     {"cmd":"register","nodeId":...,"token":...,"roles":[...]}   （可带 Noise_IK ik1 字段）
 *     {"cmd":"route-goal","target":...,"goal":{...},"routeAckId":...}
 *     {"cmd":"route-steer","target":...,"goalId":...,"payload":{...},"ack":...,"routeAckId":...}
 *     {"cmd":"route-cancel","target":...,"goalId":...,"reason":...,"routeAckId":...}
 *     {"cmd":"route-status","target":...,"goalId":...,"routeAckId":...}
 *     {"cmd":"route-attach","target":...,"goalId":...,"routeAckId":...}
 *     {"cmd":"list-nodes","routeAckId":...}
 *   服务端 → 节点:
 *     {"type":"registered","nodeId":...,"roles":[...]}
 *     {"type":"route-ack","routeAckId":...,"accepted":bool,"reason"?,"code"?}
 *     {"cmd":"goal","goal":{...,"initiatorId":...,"provenance":[...],"hopBudget":N}}
 *     {"cmd":"inject","goalId":...,"payload":{...},"ack":...}
 *     {"type":"event"/"goal_status"/"receipt"/"goal_accepted"/"attached"/"goal_snapshot", ...}
 *
 * v1.1.9 hardening（wire 向后兼容）:
 *   ① 注册 ≠ 上线：新连接要先用会话密钥发过一帧合法数据帧，才替换该 nodeId
 *      的旧连接并计入在线目录（confirm）。重放的 ik1 没有会话密钥，走不到这一步。
 *   ② 管理类一次性命令 pair-create / node-revoke / node-restore 只接受回环来源
 *      + admin token（~/.rao/admin-token），不再与注册令牌共用。
 *   ③ 按行读取带长度上限；未注册的连接有一次性握手前超时与连接数上限。
 *
 * Ported/evolved from src/master.ts (v1.0.0 MasterServer).
 */
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RAO_VERSION } from "../version.js";
import { ErrorCode, LIMITS } from "../protocol.js";
import { attachLineReader } from "../wire.js";
import type { GoalChannel, Transport } from "../orchestrator.js";
import type { DeviceRecord } from "../devices.js";
import type { RegistryClient } from "./client.js";
import {
  NoiseError, noiseResponderHandshake, noiseSplit,
} from "../runtime/noise.mjs";

export function raoStateDir(): string {
  return process.env.RAO_STATE_DIR || join(homedir(), ".rao");
}

/** enrollment token file (legacy name kept for compatibility). Given to every
 *  node — which is exactly why it must not authorize admin commands. */
export function registryTokenPath(): string {
  return join(raoStateDir(), "master-token");
}

export function registryNodesPath(): string {
  return join(raoStateDir(), "nodes.json");
}

/** enrolled device identities: pub + granted roles */
export function registryNoiseEnrollPath(): string {
  return join(raoStateDir(), "nodes-noise.json");
}

function ensureTokenFile(path: string): string {
  try {
    const token = readFileSync(path, "utf8").trim();
    if (token) return token;
  } catch { /* generate below */ }
  const token = randomBytes(20).toString("hex");
  mkdirSync(raoStateDir(), { recursive: true });
  writeFileSync(path, token + "\n");
  try {
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch { /* ignore */ }
  return token;
}

export function ensureRegistryToken(): string {
  return ensureTokenFile(registryTokenPath());
}

/** admin token file: authorizes pair-create / node-revoke / node-restore.
 *  v1.1.9: split from the enrollment token, which every enrolled node holds. */
export function registryAdminTokenPath(): string {
  return join(raoStateDir(), "admin-token");
}

export function ensureAdminToken(): string {
  return ensureTokenFile(registryAdminTokenPath());
}

/** Admin one-shots are only accepted from loopback. IPv4-mapped IPv6 peers
 *  (::ffff:127.0.0.1) count as loopback. */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/** per-IP accounting key: IPv4-mapped IPv6 peers count as their IPv4 address */
function peerKey(addr: string): string {
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

/** Deliver a final frame and close the connection without a pre-auth guard:
 *  stop reading (more of the rejected input may still be in flight), write,
 *  then FIN. destroy() right after write() can drop the frame — a close with
 *  unread inbound data turns into a RST — so destroy is only the backstop for
 *  a peer that never hangs up. */
function hangUp(sock: Socket, lastLine: string): void {
  sock.pause();
  try {
    sock.write(lastLine);
    sock.end();
  } catch { /* peer gone */ }
  setTimeout(() => {
    try { sock.destroy(); } catch { /* already gone */ }
  }, 1000).unref();
}

export const KNOWN_ROLES = ["execute", "initiate"] as const;
type Role = (typeof KNOWN_ROLES)[number];

function validRoles(roles: unknown): roles is Role[] {
  return Array.isArray(roles) &&
    roles.length > 0 &&
    roles.every((r) => KNOWN_ROLES.includes(r as Role));
}

interface NodeEntry {
  info: Record<string, unknown>;
  roles: Role[];
  lastSeen: number;
  sock: Socket | null;
  peer: string;
  /** Noise_IK session when the node registered via the secure path */
  session: NoiseSessionShape | null;
}

/** session shape returned by src/runtime/noise.mjs noiseSplit() */
interface NoiseSessionShape {
  send(plaintext: unknown): Record<string, unknown>;
  recv(frame: Record<string, unknown>): Buffer;
}

type WrappedMsg = Record<string, unknown> & { goalId?: string };

interface LedgerEntry {
  initiatorId: string;
  targetId: string;
  state: string;
  dispatchedMs: number;
  lastUpdateMs: number;
}

/** web 台账展示上限（超过淘汰最早的条目；纯内存，无持久化） */
const MAX_LEDGER_ENTRIES = 500;

interface PairingRecord {
  pub: string;   // base64
  roles: Role[];
  /** denylist: a revoked identity cannot register until re-paired or restored */
  revoked?: boolean;
}

export class RegistryServer {
  readonly port: number;
  readonly enrollmentToken: string;
  /** authorizes admin one-shots (pair-create / node-revoke), loopback only.
   *  v1.1.9: split from the enrollment token, which every enrolled node holds */
  readonly adminToken: string;
  readonly maxConnections: number;
  readonly maxConnectionsPerIp: number;
  readonly preAuthTimeoutMs: number;
  /** E2EE (Noise_IK): server static keypair (null = secure path disabled) */
  readonly noiseStatic: { priv: Buffer; pub: Buffer } | null;
  /** handshake-replay guard (per process) */
  readonly seenEphemerals = new Set<string>();
  /** pairing one-time codes: code -> {nodeId, roles, expiresMs} */
  private readonly pairingCodes = new Map<
    string, { nodeId: string; roles: Role[]; expiresMs: number }
  >();
  /** enrolled identities: nodeId -> {pub, roles} (persisted) */
  private readonly enrolled = new Map<string, PairingRecord>();
  private readonly nodes = new Map<string, NodeEntry>();
  /** goal ledger: goalId -> routing record (in-memory only) */
  private readonly ledger = new Map<string, LedgerEntry>();
  /** accepted sockets (connection caps) and their per-source-IP counts */
  private readonly liveSockets = new Set<Socket>();
  private readonly perIp = new Map<string, number>();
  private webServer: HttpServer | null = null;
  private server: Server | null = null;
  private readonly registryReload: { reload(): Promise<void> } | null;

  constructor(opts: {
    port?: number;
    registry?: { reload(): Promise<void> };
    noiseStatic?: { priv: Buffer; pub: Buffer } | null;
    maxConnections?: number;
    maxConnectionsPerIp?: number;
    preAuthTimeoutMs?: number;
  } = {}) {
    this.port = opts.port ?? 0;
    this.registryReload = opts.registry ?? null;
    this.noiseStatic = opts.noiseStatic ?? null;
    this.enrollmentToken = ensureRegistryToken();
    this.adminToken = ensureAdminToken();
    this.maxConnections = opts.maxConnections ?? LIMITS.maxConnections;
    this.maxConnectionsPerIp = opts.maxConnectionsPerIp ?? LIMITS.maxConnectionsPerIp;
    this.preAuthTimeoutMs = opts.preAuthTimeoutMs ?? LIMITS.preAuthTimeoutMs;
    this.loadEnrollments();
  }

  /* -- enrolled identities ------------------------------------------------ */

  private loadEnrollments(): void {
    try {
      const raw = JSON.parse(
        readFileSync(registryNoiseEnrollPath(), "utf8")) as Record<string, unknown>;
      for (const [nid, rec] of Object.entries(raw)) {
        // legacy format: nodeId -> pubBase64
        if (typeof rec === "string") {
          this.enrolled.set(nid, { pub: rec, roles: ["execute"] });
        } else if (rec && typeof rec === "object") {
          const r = rec as { pub?: string; roles?: unknown; revoked?: unknown };
          if (typeof r.pub === "string") {
            this.enrolled.set(nid, {
              pub: r.pub,
              roles: validRoles(r.roles) ? r.roles : ["execute"],
              ...(r.revoked === true ? { revoked: true } : {}),
            });
          }
        }
      }
    } catch { /* no enrollments yet */ }
  }

  private persistEnrollments(): void {
    mkdirSync(raoStateDir(), { recursive: true });
    const data: Record<string, PairingRecord> = {};
    for (const [nid, rec] of this.enrolled) {
      // the file keeps its old shape unless the identity is actually revoked
      data[nid] = rec.revoked
        ? { pub: rec.pub, roles: rec.roles, revoked: true }
        : { pub: rec.pub, roles: rec.roles };
    }
    writeFileSync(registryNoiseEnrollPath(), JSON.stringify(data, null, 2));
  }

  /* -- device pairing v1 (one-time code -> key possession + roles) -------- */

  /** admin-side: mint a one-time pairing code; roles granted at pairing time */
  createPairingCode(
    nodeId: string,
    roles: Role[] = ["execute"],
  ): { code: string; nodeId: string; roles: Role[]; expiresMs: number } {
    if (!validRoles(roles)) {
      throw new Error(`invalid roles: ${JSON.stringify(roles)}`);
    }
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresMs = Date.now() + 5 * 60_000;
    this.pairingCodes.set(code, { nodeId, roles, expiresMs });
    for (const [c, rec] of this.pairingCodes) {
      if (rec.expiresMs < Date.now()) this.pairingCodes.delete(c);
    }
    return { code, nodeId, roles, expiresMs };
  }

  /** device-side: consume a code; verifies key POSSESSION (the device
   *  generated its noise keypair locally and presents the public half) */
  private consumePairingCode(
    code: string, nodeId: string, noisePub: Buffer,
  ): PairingRecord {
    const rec = this.pairingCodes.get(code);
    if (!rec) throw new Error("invalid pairing code");
    if (rec.expiresMs < Date.now()) {
      this.pairingCodes.delete(code);
      throw new Error("pairing code expired");
    }
    if (rec.nodeId !== nodeId) {
      throw new Error("pairing code was issued for a different nodeId");
    }
    this.pairingCodes.delete(code); // one-time
    // a fresh pairing code is the way back for a revoked identity: re-enrolling
    // replaces the record, which clears the denylist entry
    const record: PairingRecord = { pub: noisePub.toString("base64"), roles: rec.roles };
    this.enrolled.set(nodeId, record);
    this.persistEnrollments();
    return record;
  }

  /* -- denylist (admin one-shots: node-revoke / node-restore) --------------- */

  /** revoke: the identity can no longer register and its live link is closed.
   *  Recovery is a fresh pairing code (re-pair) or node-restore — a revoked
   *  node never comes back on its own. */
  setNodeRevoked(nodeId: string, revoked: boolean): boolean {
    const rec = this.enrolled.get(nodeId);
    if (!rec) return false;
    if (revoked) rec.revoked = true;
    else delete rec.revoked;
    this.persistEnrollments();
    const node = this.nodes.get(nodeId);
    if (node && node.sock !== null) {
      const dead = node.sock;
      node.sock = null; // offline now; the close handler sees sock !== node.sock
      node.session = null;
      try { dead.destroy(); } catch { /* already gone */ }
    }
    return true;
  }

  isNodeRevoked(nodeId: string): boolean {
    return this.enrolled.get(nodeId)?.revoked === true;
  }

  /* -- node directory ------------------------------------------------------ */

  persistNodes(): void {
    const data: Record<string, unknown> = {};
    for (const [nid, node] of this.nodes) {
      data[nid] = {
        roles: node.roles,
        capabilities: node.info,
        peer: node.peer,
        lastSeen: node.lastSeen,
      };
    }
    mkdirSync(raoStateDir(), { recursive: true });
    writeFileSync(registryNodesPath(), JSON.stringify(data, null, 2));
  }

  /** directory snapshot (for list-nodes / initiator merge) */
  directory(): Array<Record<string, unknown>> {
    return [...this.nodes.entries()].map(([nid, node]) => ({
      nodeId: nid,
      roles: node.roles,
      online: node.sock !== null,
      peer: node.peer,
      capabilities: node.info,
    }));
  }

  /* -- node connection plumbing -------------------------------------------- */

  private sendToNode(nodeId: string, obj: Record<string, unknown>): void {
    const node = this.nodes.get(nodeId);
    if (!node || node.sock === null) {
      throw new Error(`node ${nodeId} not connected`);
    }
    const markDead = (why: unknown): never => {
      const deadSock = node.sock;
      node.sock = null;
      node.session = null;
      try { deadSock?.destroy(); } catch { /* already gone */ }
      throw why instanceof Error ? why : new Error(String(why));
    };
    // socket.write() 对已关闭的对端不抛异常（返回 false + 异步 error 事件），
    // 因此 try/catch 抓不到 EPIPE——必须显式检查 socket 状态。
    // 写失败后由 handleConnection 的 error/close 处理器统一标记离线。
    if (node.sock.destroyed || !node.sock.writable) {
      markDead(new Error(`node ${nodeId} socket not writable`));
    }
    const payload = node.session
      ? JSON.stringify(node.session.send(obj)) + "\n"
      : JSON.stringify(obj) + "\n";
    try {
      node.sock.write(payload);
    } catch (err) {
      markDead(err);
    }
  }

  nodeAlive(nodeId: string): boolean {
    const node = this.nodes.get(nodeId);
    return Boolean(node && node.sock !== null);
  }

  nodeRoles(nodeId: string): Role[] | null {
    const node = this.nodes.get(nodeId);
    return node ? node.roles : null;
  }

  /* -- routing (ledger-based) ------------------------------------------------ */

  /** 台账写入统一入口：容量上限，超过淘汰最早条目 */
  private ledgerPut(gid: string, entry: LedgerEntry): void {
    this.ledger.delete(gid); // 重新派发同名 goalId 时保持插入序
    this.ledger.set(gid, entry);
    while (this.ledger.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.ledger.keys().next().value;
      if (oldest === undefined) break;
      this.ledger.delete(oldest);
    }
  }

  private ledgerRoute(frame: WrappedMsg, fromNodeId: string): void {
    const gid = frame.goalId ?? undefined;
    if (!gid) return;
    const entry = this.ledger.get(gid);
    if (!entry) return;
    // 只有该 goal 的执行端可以往回发帧：其他节点（哪怕也持有合法身份）
    // 不得向别人的 goal 注入事件/回执/状态
    if (entry.targetId !== fromNodeId) {
      if (entry.initiatorId !== fromNodeId) {
        console.error(
          `[registry] dropped ${String(frame.type ?? "frame")} for goal ${gid}: ` +
          `node ${fromNodeId} is not its executor`);
      }
      return; // not ours / self-dispatched: nothing to route back
    }
    if (frame.type === "goal_status") {
      entry.state = String(frame.status ?? "unknown");
      entry.lastUpdateMs = Date.now();
    }
    try {
      this.sendToNode(entry.initiatorId, { ...frame, from: fromNodeId });
    } catch {
      // initiator link down: drop; its reconnect + route-attach recovers
    }
  }

  private handleRoute(
    msg: WrappedMsg,
    fromNodeId: string,
    send: (obj: Record<string, unknown>) => void,
  ): void {
    const deny = (code: string, reason: string): void => {
      send({
        type: "route-ack", routeAckId: msg.routeAckId, accepted: false,
        code, reason,
      });
    };
    if (msg.cmd === "route-goal") {
      const node = this.nodes.get(fromNodeId)!;
      if (!node.roles.includes("initiate")) {
        return deny(ErrorCode.RoleDenied,
          `node ${fromNodeId} lacks the initiate role`);
      }
      const target = String(msg.target ?? "");
      const goal = (msg.goal ?? {}) as Record<string, unknown>;
      const gid = String(goal.goalId ?? "");
      if (!gid) return deny(ErrorCode.InvalidMessage, "goal.goalId required");
      // goalId 归属：同一个 goalId 只能属于一组（发起方 → 目标）。同一组合的
      // 重发放行；换人或换目标一律拒绝，否则台账项会被覆盖、原发起方失联。
      const held = this.ledger.get(gid);
      if (held && (held.initiatorId !== fromNodeId || held.targetId !== target)) {
        return deny(ErrorCode.GoalConflict,
          `goal ${gid} already belongs to ${held.initiatorId} → ${held.targetId}`);
      }
      const tNode = this.nodes.get(target);
      if (!tNode) return deny(ErrorCode.NodeOffline, `unknown target node ${target}`);
      if (tNode.sock === null) return deny(ErrorCode.NodeOffline, `target node ${target} offline`);
      if (!tNode.roles.includes("execute")) {
        return deny(ErrorCode.TargetNotExecutor,
          `target node ${target} lacks the execute role`);
      }
      const provenance = Array.isArray(goal.provenance) ? goal.provenance as string[] : [];
      if (provenance.includes(target)) {
        return deny(ErrorCode.CycleDetected,
          `route cycle: ${target} already in provenance ${JSON.stringify(provenance)}`);
      }
      const hopBudget = Number(goal.hopBudget ?? 2);
      if (!Number.isFinite(hopBudget) || hopBudget <= 0) {
        return deny(ErrorCode.HopBudgetExceeded, `hopBudget exhausted (${hopBudget})`);
      }
      const envelope = {
        ...goal,
        initiatorId: fromNodeId,
        provenance: [...provenance, fromNodeId],
        hopBudget: hopBudget - 1,
      };
      this.ledgerPut(gid, {
        initiatorId: fromNodeId, targetId: target,
        state: "dispatched", dispatchedMs: Date.now(), lastUpdateMs: Date.now(),
      });
      try {
        this.sendToNode(target, { cmd: "goal", goal: envelope });
      } catch (err) {
        this.ledger.delete(gid);
        return deny(ErrorCode.NodeOffline, String((err as Error).message ?? err));
      }
      send({
        type: "route-ack", routeAckId: msg.routeAckId, accepted: true,
        goalId: gid, target,
      });
      return;
    }
    if (msg.cmd === "route-steer" || msg.cmd === "route-cancel") {
      const node = this.nodes.get(fromNodeId)!;
      if (!node.roles.includes("initiate")) {
        return deny(ErrorCode.RoleDenied,
          `node ${fromNodeId} lacks the initiate role`);
      }
      const gid = String(msg.goalId ?? "");
      const entry = this.ledger.get(gid);
      if (!entry) return deny(ErrorCode.GoalNotFound, `unknown goalId ${gid}`);
      if (entry.initiatorId !== fromNodeId) {
        return deny(ErrorCode.RoleDenied,
          `goal ${gid} was dispatched by ${entry.initiatorId}, not ${fromNodeId}`);
      }
      if (!this.nodeAlive(entry.targetId)) {
        return deny(ErrorCode.NodeOffline, `target node ${entry.targetId} offline`);
      }
      const injectFrame = msg.cmd === "route-cancel"
        ? {
          cmd: "inject", goalId: gid,
          payload: { type: "cancel", reason: msg.reason ?? "user requested" },
          ack: msg.ack,
        }
        : { cmd: "inject", goalId: gid, payload: msg.payload ?? {}, ack: msg.ack };
      try {
        this.sendToNode(entry.targetId, injectFrame);
      } catch (err) {
        return deny(ErrorCode.NodeOffline, String((err as Error).message ?? err));
      }
      send({ type: "route-ack", routeAckId: msg.routeAckId, accepted: true, goalId: gid });
      return;
    }
    if (msg.cmd === "route-status" || msg.cmd === "route-attach") {
      const node = this.nodes.get(fromNodeId)!;
      if (!node.roles.includes("initiate")) {
        return deny(ErrorCode.RoleDenied,
          `node ${fromNodeId} lacks the initiate role`);
      }
      const gid = String(msg.goalId ?? "");
      const entry = this.ledger.get(gid);
      if (!entry) return deny(ErrorCode.GoalNotFound, `unknown goalId ${gid}`);
      if (entry.initiatorId !== fromNodeId) {
        return deny(ErrorCode.RoleDenied,
          `goal ${gid} was dispatched by ${entry.initiatorId}, not ${fromNodeId}`);
      }
      if (!this.nodeAlive(entry.targetId)) {
        return deny(ErrorCode.NodeOffline, `target node ${entry.targetId} offline`);
      }
      const target = entry.targetId;
      try {
        if (msg.cmd === "route-status") {
          this.sendToNode(target, { cmd: "status", goalId: gid });
        } else {
          this.sendToNode(target, { cmd: "attach", goalId: gid });
        }
      } catch (err) {
        return deny(ErrorCode.NodeOffline, String((err as Error).message ?? err));
      }
      send({ type: "route-ack", routeAckId: msg.routeAckId, accepted: true, goalId: gid });
      return;
    }
    if (msg.cmd === "list-nodes") {
      send({
        type: "node-list", routeAckId: msg.routeAckId,
        nodes: this.directory(),
      });
      return;
    }
    send({
      type: "error",
      message: `unknown route cmd ${JSON.stringify(msg.cmd)}`,
    });
  }

  /* -- lifecycle / connection handling -------------------------------------- */

  start(port?: number): Promise<number> {
    const p = port ?? this.port;
    return new Promise((resolve, reject) => {
      const server = createServer((sock) => {
        this.handleConnection(sock);
      });
      server.on("error", reject);
      server.listen(p, "0.0.0.0", () => {
        const addr = server.address() as { port: number };
        this.server = server;
        resolve(addr.port);
      });
    });
  }

  /** 只读状态页数据源（节点目录 + goal 台账；不含 goal 明文内容） */
  webStatus(): Record<string, unknown> {
    return {
      generatedMs: Date.now(),
      registryVersion: RAO_VERSION,
      nodes: this.directory(),
      goals: [...this.ledger.entries()].map(([goalId, e]) => ({
        goalId,
        initiatorId: e.initiatorId,
        targetId: e.targetId,
        state: e.state,
        dispatchedMs: e.dispatchedMs,
        lastUpdateMs: e.lastUpdateMs,
      })),
    };
  }

  /** 只读状态页（默认绑 127.0.0.1；bindPublic 才绑 0.0.0.0） */
  startWeb(port: number, bindPublic = false): Promise<number> {
    const http = createHttpServer((req, res) => {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      const url = (req.url ?? "/").split("?")[0];
      if (url === "/status") {
        res.end(JSON.stringify(this.webStatus()));
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(webPageHtml());
    });
    this.webServer = http;
    return new Promise((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, bindPublic ? "0.0.0.0" : "127.0.0.1", () => {
        resolve((http.address() as { port: number }).port);
      });
    });
  }

  stop(): void {
    this.server?.close();
    this.webServer?.close();
  }

  private handleConnection(sock: Socket): void {
    const peer = sock.remoteAddress ?? "?";
    // 连接数上限：未认证连接也能耗尽文件句柄与内存，所以先于一切检查
    const ip = peerKey(peer);
    const fromIp = this.perIp.get(ip) ?? 0;
    if (this.liveSockets.size >= this.maxConnections || fromIp >= this.maxConnectionsPerIp) {
      console.error(
        `[registry] connection limit reached (${this.liveSockets.size} total, ` +
        `${fromIp} from ${ip}); rejecting ${peer}`);
      hangUp(sock, JSON.stringify({
        type: "error", code: ErrorCode.RateLimited, message: "too many connections",
      }) + "\n");
      return;
    }
    this.liveSockets.add(sock);
    this.perIp.set(ip, fromIp + 1);
    sock.on("close", () => {
      this.liveSockets.delete(sock);
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left > 0) this.perIp.set(ip, left);
      else this.perIp.delete(ip);
    });
    sock.setNoDelay?.(true);
    // 与 daemon 侧对齐：内核保活，避免静默死链
    sock.setKeepAlive?.(true, 10000);
    let nodeId: string | null = null;
    let session: NoiseSessionShape | null = null;
    /** the server already hung up on this connection (rejected / overflowed) */
    let dead = false;
    const writeLine = (obj: Record<string, unknown>): void => {
      try {
        if (session) {
          sock.write(JSON.stringify(session.send(obj)) + "\n");
        } else {
          sock.write(JSON.stringify(obj) + "\n");
        }
      } catch {
        // 写失败（对端已死）：关闭本连接；状态由 close 处理器清理
        try { sock.destroy(); } catch { /* already gone */ }
      }
    };
    // 握手前超时：一次性守卫，注册成功即清除。注册之后不设任何空闲超时
    // （AGENTS.md §4.4：安静阶段如 wait_file 会杀死桥）。
    const preAuthGuard = setTimeout(() => {
      console.error(`[registry] no register from ${peer} within ${this.preAuthTimeoutMs}ms; closing`);
      sock.destroy();
    }, this.preAuthTimeoutMs);
    // 按行读取带长度上限：注册前很紧（register 帧很小），注册后放宽
    attachLineReader(
      sock,
      () => (nodeId === null ? LIMITS.preAuthLineMax : LIMITS.lineMax),
      (raw) => {
        const line = raw.trim();
        if (!line || dead || sock.destroyed) return;
        if (session && nodeId !== null) {
          let frame: WrappedMsg;
          try { frame = JSON.parse(line); } catch { return; }
          let msg: WrappedMsg;
          try {
            msg = JSON.parse(session.recv(frame).toString("utf8")) as WrappedMsg;
          } catch {
            // replay/tamper: fail-closed — drop the link
            sock.destroy();
            return;
          }
          if (!this.confirm(nodeId, sock, session)) return;
          this.handleAuthenticated(msg, nodeId, writeLine, sock);
          return;
        }
        let msg: WrappedMsg;
        try { msg = JSON.parse(line); } catch { return; }
        if (nodeId === null) {
          this.handleFirstLine(msg, sock, peer, writeLine, (nid, _roles, sess) => {
            nodeId = nid;
            session = sess;
            clearTimeout(preAuthGuard);
          });
          // handleFirstLine ends the socket for one-shots and rejections: a
          // rejected connection must not get a second chance at registering
          if (sock.writableEnded) dead = true;
          return;
        }
        if (!this.confirm(nodeId, sock, null)) return;
        this.handleAuthenticated(msg, nodeId, writeLine, sock);
      },
      () => {
        console.error(`[registry] line exceeds the limit from ${peer}; closing`);
        hangUp(sock, JSON.stringify({
          type: "error", code: ErrorCode.FrameTooLarge, message: "line too large",
        }) + "\n");
      },
    );
    sock.on("close", () => {
      // one-shots and rejections never register: their guard would otherwise
      // fire long after the connection is gone and log a bogus timeout
      clearTimeout(preAuthGuard);
      if (nodeId) {
        const node = this.nodes.get(nodeId);
        if (node && node.sock === sock) {
          node.sock = null; // offline, keep record
          node.session = null;
        }
      }
    });
    sock.on("error", () => {
      // 异步写错误（EPIPE/ECONNRESET）：立即把节点标记离线，
      // 不等 close 事件——否则 registry 与节点状态分叉。
      if (nodeId) {
        const node = this.nodes.get(nodeId);
        if (node && node.sock === sock) {
          node.sock = null;
          node.session = null;
        }
      }
    });
  }

  /**
   * 注册成功 ≠ 上线。新连接要用会话密钥发过一帧合法数据帧，才成为该
   * nodeId 的在线链路并关闭旧连接。重放的 ik1 握手能走完，但攻击者没有
   * 会话密钥，产生不了合法数据帧，所以永远替换不了受害者的连接。
   * 返回 false 表示这条连接不得继续处理该帧（已撤销或未知节点）。
   */
  private confirm(nid: string, sock: Socket, session: NoiseSessionShape | null): boolean {
    if (this.enrolled.get(nid)?.revoked) {
      sock.destroy(); // revoked while this link was pending or live
      return false;
    }
    const node = this.nodes.get(nid);
    if (!node) {
      sock.destroy();
      return false;
    }
    if (node.sock !== sock) {
      if (node.sock !== null) {
        console.error(
          `[registry] node ${nid} resumed from ${sock.remoteAddress ?? "?"}; closing its previous link`);
        try { node.sock.destroy(); } catch { /* stale */ }
      }
      node.sock = sock;
      node.session = session;
      node.peer = sock.remoteAddress ?? node.peer;
      node.lastSeen = Date.now();
      this.persistNodes();
      void this.registryReload?.reload().catch(() => { /* registry optional */ });
    }
    return true;
  }

  /** admin one-shots never travel over the network:
   *  loopback peer AND the admin token (not the enrollment token) */
  private requireAdmin(sock: Socket, msg: WrappedMsg): void {
    if (!isLoopbackAddress(sock.remoteAddress)) {
      throw new Error("admin commands are only accepted from loopback");
    }
    if (msg.adminToken !== this.adminToken) {
      throw new Error("admin token mismatch");
    }
  }

  private handleAuthenticated(
    msg: WrappedMsg,
    nodeId: string,
    writeLine: (obj: Record<string, unknown>) => void,
    _sock: Socket,
  ): void {
    // 应用层心跳应答：daemon 每 15s 发 ping，registry 必须回 pong，
    // 否则 daemon 会判定链路死亡并周期性重连（会打断长 goal）。
    if (msg.cmd === "ping") {
      writeLine({ type: "pong", ts: Date.now() });
      const node = this.nodes.get(nodeId);
      if (node) node.lastSeen = Date.now();
      return;
    }
    if (msg.cmd && String(msg.cmd).startsWith("route-") || msg.cmd === "list-nodes") {
      this.handleRoute(msg, nodeId, writeLine);
      const node = this.nodes.get(nodeId);
      if (node) node.lastSeen = Date.now();
      return;
    }
    // frames with a goalId routed by the ledger (events/receipts/status/...)
    if (msg.goalId) {
      this.ledgerRoute(msg, nodeId);
      const node = this.nodes.get(nodeId);
      if (node) node.lastSeen = Date.now();
      return;
    }
    const node = this.nodes.get(nodeId);
    if (node) node.lastSeen = Date.now();
  }

  private handleFirstLine(
    msg: WrappedMsg,
    sock: Socket,
    peer: string,
    writeLine: (obj: Record<string, unknown>) => void,
    onRegistered: (nodeId: string, roles: Role[], session: NoiseSessionShape | null) => void,
  ): void {
    const reject = (message: string, code?: string): void => {
      writeLine({ type: "error", code, message });
      // end() flushes the error frame; destroy() right after write() may drop
      // it. The peer is unregistered, so the pre-auth guard still closes this
      // socket if it never hangs up.
      sock.end();
    };
    // one-shot control lines before any register: pairing endpoints
    if (msg.cmd === "pair-create") {
      // admin-only: a loopback peer holding the admin token. NOT the enrollment
      // token — every enrolled node has that one (v1.1.9 split)
      try {
        this.requireAdmin(sock, msg);
        const roles: Role[] = validRoles(msg.roles) ? msg.roles : ["execute"];
        const made = this.createPairingCode(String(msg.nodeId ?? ""), roles);
        writeLine({
          type: "pair-code", code: made.code, nodeId: made.nodeId,
          roles: made.roles, expiresMs: made.expiresMs,
          masterVersion: RAO_VERSION,
        });
      } catch (err) {
        writeLine({
          type: "error",
          message: String((err as Error)?.message ?? err),
        });
      }
      sock.end();
      return;
    }
    if (msg.cmd === "node-revoke" || msg.cmd === "node-restore") {
      const revoke = msg.cmd === "node-revoke";
      try {
        this.requireAdmin(sock, msg);
        const target = String(msg.nodeId ?? "");
        if (!this.setNodeRevoked(target, revoke)) {
          throw new Error(`node ${target} has no paired identity`);
        }
        console.error(`[registry] node ${target} ${revoke ? "revoked" : "restored"} by admin`);
        writeLine({ type: revoke ? "revoked" : "restored", nodeId: target });
      } catch (err) {
        writeLine({
          type: "error",
          message: String((err as Error)?.message ?? err),
        });
      }
      sock.end();
      return;
    }
    if (msg.cmd === "pair") {
      // device presents its locally-generated noise public key + granted roles
      try {
        const code = String(msg.code ?? "");
        const nid = String(msg.nodeId ?? "");
        const noisePub = Buffer.from(String(msg.noisePub ?? ""), "base64");
        if (!nid || noisePub.length !== 32) {
          throw new Error("nodeId and 32-byte noisePub required");
        }
        const record = this.consumePairingCode(code, nid, noisePub);
        writeLine({
          type: "paired", nodeId: nid, roles: record.roles,
          masterNoisePub: (this.noiseStatic?.pub ?? Buffer.alloc(0)).toString("base64"),
          enrollmentToken: this.enrollmentToken,
          masterVersion: RAO_VERSION,
        });
      } catch (err) {
        writeLine({
          type: "error",
          message: String((err as Error)?.message ?? err),
        });
      }
      sock.end();
      return;
    }
    // first line must be a valid register
    if (msg.cmd !== "register" || msg.token !== this.enrollmentToken) {
      reject("register with valid token first");
      return;
    }
    const nid = msg.nodeId as string | undefined;
    if (!nid) {
      reject("nodeId required");
      return;
    }
    const claimed = validRoles(msg.roles) ? msg.roles : ["execute" as Role];
    const enrolled = this.enrolled.get(nid);
    if (enrolled?.revoked) {
      // denylist: a revoked identity stays out until it is re-paired or restored
      reject(`node ${nid} is revoked; re-pair to re-enroll`, ErrorCode.NodeRevoked);
      return;
    }

    let session: NoiseSessionShape | null = null;
    let roles: Role[];
    if (msg.sec === "noise-ik-v1") {
      // secure register: identity binding + server-authoritative roles
      if (!enrolled) {
        reject(`node ${nid} has no paired noise identity; pair first`);
        return;
      }
      if (!this.noiseStatic) {
        reject("registry has no noise static key configured");
        return;
      }
      try {
        const res = noiseResponderHandshake(
          this.noiseStatic,
          `rao-node-link|v1|${nid}`,
          msg as unknown as Record<string, unknown>,
          this.seenEphemerals,
          Buffer.from(JSON.stringify({
            registered: true, masterVersion: RAO_VERSION,
          })),
        );
        if (!res.initiatorStaticPub.equals(Buffer.from(enrolled.pub, "base64"))) {
          throw new NoiseError("initiator identity mismatch");
        }
        // capabilities arrive ENCRYPTED (res.payload) — msg.pl is ciphertext
        let capabilities: Record<string, unknown> = {};
        try {
          capabilities = JSON.parse(res.payload.toString("utf8"));
        } catch { /* empty/legacy payload tolerated */ }
        session = noiseSplit(res.hs, false);
        // 服务端权威：授权只认配对登记的角色位。claimed 是节点自报，
        // 不构成授权依据；仅当二者不一致时告警（旧版 node-key.json
        // 可能没有 roles 字段，不能因元数据漂移拒绝注册）。
        roles = enrolled.roles;
        if (JSON.stringify(claimed) !== JSON.stringify(roles)) {
          console.error(
            `[registry] node ${nid} claimed roles ${JSON.stringify(claimed)}, using enrolled ${JSON.stringify(roles)}`,
          );
        }
        const reply = res.reply as Record<string, unknown>;
        reply.type = "registered";
        reply.nodeId = nid;
        reply.roles = roles;
        writeLine(reply);
      } catch (err) {
        reject(`noise handshake failed: ${String((err as Error)?.message ?? err)}`);
        return;
      }
    } else {
      // plain register: never may claim a paired identity or the initiate role
      if (enrolled) {
        reject(`node ${nid} has a paired noise identity; register via noise-ik-v1`);
        return;
      }
      if (claimed.includes("initiate")) {
        reject("the initiate role requires a paired identity (noise-ik-v1)");
        return;
      }
      roles = ["execute"];
      writeLine({
        type: "registered", nodeId: nid, roles, masterVersion: RAO_VERSION,
      });
    }

    // 注册成功 ≠ 上线：这条连接要发过一帧（confirm）才替换旧连接。在那之前
    // 它只是「已认证、待确认」——不计入在线目录，也不接管旧链路。
    const prev = this.nodes.get(nid);
    const prevLive = prev && prev.sock !== null ? prev : null;
    this.nodes.set(nid, {
      info: (msg.capabilities ?? {}) as Record<string, unknown>,
      roles,
      lastSeen: Date.now(),
      sock: prevLive?.sock ?? null,
      peer: prevLive?.peer ?? peer,
      session: prevLive?.session ?? null,
    });
    this.persistNodes();
    onRegistered(nid, roles, session);
  }
}

/* ------------------------------------------------------------------------ *
 * RegistryTransport: rides the INITIATOR's own registry link.
 * ------------------------------------------------------------------------ */
export class RegistryTransport implements Transport {
  constructor(private readonly client: RegistryClient) {}

  async openSession(
    goalId: string,
    device: DeviceRecord,
    goal: import("../protocol.js").DispatchedGoal,
  ): Promise<GoalChannel> {
    const ch = this.client.openChannel(goalId);
    const ack = await this.client.routeGoal(device.id, goal, goalId);
    if (!ack.accepted) {
      this.client.closeChannel(goalId);
      throw new (await import("../protocol.js")).RaoError(
        (ack.code ?? ErrorCode.NodeOffline) as never,
        `registry route denied: ${ack.reason ?? "unknown"}`,
      );
    }
    return ch;
  }

  async openResumeSession(
    goalId: string,
    device: DeviceRecord,
  ): Promise<GoalChannel> {
    const ch = this.client.openChannel(goalId);
    await this.client.routeAttach(device.id, goalId);
    return ch;
  }

  async steer(
    device: DeviceRecord,
    goalId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    return this.client.routeSteer(device.id, goalId, payload);
  }

  async provision(): Promise<{ checked: boolean; deployed: boolean }> {
    return { checked: true, deployed: false }; // registry nodes self-manage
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

/* ------------------------------------------------------------------------ *
 * MultiTransport: routes per device (transport=="node" -> RegistryTransport).
 * ------------------------------------------------------------------------ */
export class MultiTransport implements Transport {
  constructor(
    private readonly ssh: Transport,
    private readonly registry: RegistryTransport | null,
  ) {}

  private forDevice(device: DeviceRecord): Transport | null {
    if (device.transport === "node") return this.registry;
    return this.ssh;
  }

  async openSession(
    goalId: string,
    device: DeviceRecord,
    goal: import("../protocol.js").DispatchedGoal,
  ): Promise<GoalChannel> {
    const t = this.forDevice(device);
    if (!t) throw new Error(`no transport for device ${device.id}`);
    return t.openSession(goalId, device, goal);
  }

  canResume(device: DeviceRecord): boolean {
    const t = this.forDevice(device);
    return typeof t?.openResumeSession === "function" && t.canResume?.(device) !== false;
  }

  async openResumeSession(
    goalId: string,
    device: DeviceRecord,
  ): Promise<GoalChannel> {
    const t = this.forDevice(device);
    if (!t?.openResumeSession || t.canResume?.(device) === false) {
      // not a link problem: nothing is ever going to attach this goal
      throw new (await import("../protocol.js")).RaoError(
        ErrorCode.GoalNotFound,
        `transport cannot re-attach goals on ${device.id}`,
      );
    }
    return t.openResumeSession(goalId, device);
  }

  async provision(device: DeviceRecord): Promise<unknown> {
    const t = this.forDevice(device);
    return t?.provision ? t.provision(device) : { checked: false };
  }

  async steer(
    device: DeviceRecord,
    goalId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const t = this.forDevice(device);
    if (t?.steer) return t.steer(device, goalId, payload);
    return false;
  }

  async goalEvents(
    device: DeviceRecord,
    goalId: string,
  ): Promise<import("../protocol.js").RaoEvent[] | null> {
    const t = this.forDevice(device);
    if (t?.goalEvents) return t.goalEvents(device, goalId);
    return null;
  }
}

/* ------------------------------------------------------------------------ *
 * 内联只读状态页（零依赖、无外部资源；2 秒轮询 /status）
 * 安全口径：仅元数据（节点/角色/在线/goal 路由状态），不展示 goal
 * objective/plan 明文；不含 token/公钥/私钥。
 * ------------------------------------------------------------------------ */
export function webPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rao registry</title>
<style>
  body { font-family: ui-monospace, Consolas, monospace; background: #111; color: #ddd; margin: 2rem; }
  h1 { font-size: 1.2rem; color: #9cf; }
  h2 { font-size: 1rem; color: #9cf; margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; font-size: .85rem; }
  th, td { border: 1px solid #333; padding: .35rem .6rem; text-align: left; }
  th { color: #9cf; background: #1a1a1a; }
  .on { color: #6c6; } .off { color: #c66; }
  .role { color: #fc6; }
  .meta { color: #777; font-size: .75rem; }
  tr:hover { background: #1c1c1c; }
</style>
</head>
<body>
<h1>rao registry <span class="meta" id="ver"></span></h1>
<p class="meta">只读状态页 · 每 2s 轮询 /status · 绑定地址见启动参数（默认仅本机）</p>
<h2>节点 <span class="meta" id="nodeCount"></span></h2>
<table id="nodes"><thead><tr>
<th>nodeId</th><th>roles</th><th>在线</th><th>peer</th><th>最后活跃</th></tr></thead><tbody></tbody></table>
<h2>goal 台账 <span class="meta" id="goalCount"></span></h2>
<table id="goals"><thead><tr>
<th>goalId</th><th>发起者</th><th>目标</th><th>状态</th><th>派发时间</th><th>最后更新</th></tr></thead><tbody></tbody></table>
<script>
function fmt(ms) { return ms ? new Date(ms).toLocaleTimeString() : "-"; }
async function refresh() {
  try {
    const s = await (await fetch("/status")).json();
    document.getElementById("ver").textContent = "v" + s.registryVersion;
    const nb = document.querySelector("#nodes tbody");
    nb.innerHTML = "";
    for (const n of s.nodes) {
      nb.insertAdjacentHTML("beforeend",
        "<tr><td>" + n.nodeId + "</td><td><span class='role'>[" + (n.roles||[]).join(",") + "]</span></td>"
        + "<td class='" + (n.online ? "on" : "off") + "'>" + (n.online ? "● 在线" : "○ 离线") + "</td>"
        + "<td>" + (n.peer || "-") + "</td><td>" + fmt(n.lastSeen) + "</td></tr>");
    }
    document.getElementById("nodeCount").textContent = "(" + s.nodes.length + ")";
    const gb = document.querySelector("#goals tbody");
    gb.innerHTML = "";
    for (const g of s.goals) {
      gb.insertAdjacentHTML("beforeend",
        "<tr><td>" + g.goalId.slice(0, 8) + "…</td><td>" + g.initiatorId + "</td><td>" + g.targetId
        + "</td><td>" + g.state + "</td><td>" + fmt(g.dispatchedMs) + "</td><td>" + fmt(g.lastUpdateMs) + "</td></tr>");
    }
    document.getElementById("goalCount").textContent = "(" + s.goals.length + ")";
  } catch { /* registry unavailable */ }
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;
}
