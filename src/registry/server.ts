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
 * Ported/evolved from src/master.ts (v1.0.0 MasterServer).
 */
import { createServer, type Server, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RAO_VERSION } from "../version.js";
import { ErrorCode } from "../protocol.js";
import type { GoalChannel, Transport } from "../orchestrator.js";
import type { DeviceRecord } from "../devices.js";
import type { RegistryClient } from "./client.js";
import {
  NoiseError, noiseResponderHandshake, noiseSplit,
} from "../runtime/noise.mjs";

export function raoStateDir(): string {
  return process.env.RAO_STATE_DIR || join(homedir(), ".rao");
}

/** legacy file name kept for compatibility (contains the admin/enroll token) */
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

export function ensureRegistryToken(): string {
  const path = registryTokenPath();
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
}

interface PairingRecord {
  pub: string;   // base64
  roles: Role[];
}

export class RegistryServer {
  readonly port: number;
  readonly enrollmentToken: string;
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
  private server: Server | null = null;
  private readonly registryReload: { reload(): Promise<void> } | null;

  constructor(opts: {
    port?: number;
    registry?: { reload(): Promise<void> };
    noiseStatic?: { priv: Buffer; pub: Buffer } | null;
  } = {}) {
    this.port = opts.port ?? 0;
    this.registryReload = opts.registry ?? null;
    this.noiseStatic = opts.noiseStatic ?? null;
    this.enrollmentToken = ensureRegistryToken();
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
          const r = rec as { pub?: string; roles?: unknown };
          if (typeof r.pub === "string") {
            this.enrolled.set(nid, {
              pub: r.pub,
              roles: validRoles(r.roles) ? r.roles : ["execute"],
            });
          }
        }
      }
    } catch { /* no enrollments yet */ }
  }

  private persistEnrollments(): void {
    mkdirSync(raoStateDir(), { recursive: true });
    const data: Record<string, PairingRecord> = {};
    for (const [nid, rec] of this.enrolled) data[nid] = rec;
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
    const record: PairingRecord = { pub: noisePub.toString("base64"), roles: rec.roles };
    this.enrolled.set(nodeId, record);
    this.persistEnrollments();
    return record;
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
    if (node.session) {
      node.sock.write(JSON.stringify(node.session.send(obj)) + "\n");
      return;
    }
    node.sock.write(JSON.stringify(obj) + "\n");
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

  private ledgerRoute(frame: WrappedMsg, fromNodeId: string): void {
    const gid = frame.goalId ?? undefined;
    if (!gid) return;
    const entry = this.ledger.get(gid);
    if (!entry || entry.initiatorId === fromNodeId) return; // not ours / self
    if (frame.type === "goal_status") {
      entry.state = String(frame.status ?? "unknown");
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
      this.ledger.set(gid, { initiatorId: fromNodeId, targetId: target, state: "dispatched" });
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

  stop(): void {
    this.server?.close();
  }

  private handleConnection(sock: Socket): void {
    sock.setNoDelay?.(true);
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => { /* socket error handled below */ });
    let nodeId: string | null = null;
    let session: NoiseSessionShape | null = null;
    const peer = sock.remoteAddress ?? "?";
    const writeLine = (obj: Record<string, unknown>): void => {
      if (session) {
        sock.write(JSON.stringify(session.send(obj)) + "\n");
      } else {
        sock.write(JSON.stringify(obj) + "\n");
      }
    };
    rl.on("line", (raw) => {
      const line = raw.trim();
      if (!line) return;
      console.error(`[registry] raw (${nodeId ?? "anon"}): ${line.slice(0, 80)}`);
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
        this.handleAuthenticated(msg, nodeId, writeLine, sock);
        return;
      }
      let msg: WrappedMsg;
      try { msg = JSON.parse(line); } catch { return; }
      if (nodeId === null) {
        this.handleFirstLine(msg, sock, peer, writeLine, (nid, roles, sess) => {
          nodeId = nid;
          session = sess;
          void roles;
        });
        return;
      }
      this.handleAuthenticated(msg, nodeId, writeLine, sock);
    });
    sock.on("close", () => {
      if (nodeId) {
        const node = this.nodes.get(nodeId);
        if (node && node.sock === sock) node.sock = null; // offline, keep record
      }
    });
    sock.on("error", () => { /* close will follow */ });
  }

  private handleAuthenticated(
    msg: WrappedMsg,
    nodeId: string,
    writeLine: (obj: Record<string, unknown>) => void,
    _sock: Socket,
  ): void {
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
    const reject = (message: string): void => {
      writeLine({ type: "error", message });
      sock.destroy();
    };
    // one-shot control lines before any register: pairing endpoints
    if (msg.cmd === "pair-create") {
      // admin-only: possession of the local registry token
      try {
        if (msg.adminToken !== this.enrollmentToken) {
          throw new Error("admin token mismatch");
        }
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
        roles = enrolled.roles; // server-authoritative
        if (JSON.stringify(claimed) !== JSON.stringify(roles)) {
          throw new NoiseError(
            `roles mismatch: claimed ${JSON.stringify(claimed)}, enrolled ${JSON.stringify(roles)}`,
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

    const prev = this.nodes.get(nid);
    if (prev && prev.sock !== null) {
      try { prev.sock.destroy(); } catch { /* stale */ }
    }
    this.nodes.set(nid, {
      info: (msg.capabilities ?? {}) as Record<string, unknown>,
      roles,
      lastSeen: Date.now(),
      sock,
      peer,
      session,
    });
    this.persistNodes();
    void this.registryReload?.reload().catch(() => { /* registry optional */ });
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

  async openResumeSession(
    goalId: string,
    device: DeviceRecord,
  ): Promise<GoalChannel> {
    const t = this.forDevice(device);
    if (!t?.openResumeSession) {
      throw new Error(`transport cannot resume for device ${device.id}`);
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
