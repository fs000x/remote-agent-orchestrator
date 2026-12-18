/**
 * rao server — the registry / routing / enrollment / admin service
 * (DESIGN-V2 §5.1, §6, §7, §14). One process per deployment, listens on
 * 9700 for node links (rao-link/2 only; v1 nodes get
 * LINK_VERSION_UNSUPPORTED) and keeps its state in a data directory:
 *
 *   server-key.json      X25519 static identity root (0600, back it up)
 *   nodes.json           nodeId → roles / pub / createdAt / lastSeen / revoked / remoteVersion
 *   bundles.json         bundleId → nodeId / roles / tokenHash / exp / usedAt (never the token)
 *   local-admin.token    loopback-only admin CLI credential (0600)
 *   audit.log            JSON Lines, 10 MB × 5
 *
 * Register (§6.1): Noise_IK v2 with prologue `rao-node-link|v2|<nodeId>`;
 * the token is only ever in the encrypted payload (pl); first registration
 * trusts a bundle token, after that the initiator key must equal the one on
 * file; the node first confirms with an encrypted `confirm` frame and only
 * then replaces the previous connection (§6.2, 5 s confirm timeout).
 *
 * Routing (§6.4): the goal ledger is in memory; only the goal's executor
 * may send frames back for it; route-goal waits up to 3 s for the executor's
 * goal_accepted/goal_rejected; route-attach without a ledger entry waits
 * for `attached.initiatorId` to match before rebuilding the entry.
 *
 * Admin (§6.5): an `admin`-role node or the loopback `local-admin`
 * connection sends {cmd:"admin", op, params, adminReqId}.
 */
import { createServer, type Server, type Socket } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { RAO_VERSION } from "../version.js";
import {
  ErrorCode, LIMITS, LINK_VERSION, type ErrorCodeValue,
} from "../protocol.js";
import { attachLineReader } from "../wire.js";
import {
  NoiseError, noiseResponderHandshake, noiseSplit, x25519PublicFromPrivate,
} from "../runtime/noise.mjs";
import { tokenEquals } from "../core/credentials.js";
import { writeFileAtomic, writeFileAtomicSync, parseJsonStrict, FileError } from "../core/jsonfile.js";
import { AuditLog } from "../core/audit.js";
import {
  ROLES, encodeJoinBundle, fingerprintOf, type NodeRole,
} from "../core/join.js";
import { NODE_ID_PATTERN } from "../core/config.js";
import { isLoopbackAddress } from "../core/netaddr.js";

export { isLoopbackAddress };

export function raoStateDir(): string {
  return process.env.RAO_STATE_DIR || join(homedir(), ".rao");
}

export interface ServerPaths {
  dir: string;
  key: string;
  nodes: string;
  bundles: string;
  adminToken: string;
  audit: string;
  config: string;
}

export function serverPaths(dir: string = join(raoStateDir(), "server")): ServerPaths {
  return {
    dir,
    key: join(dir, "server-key.json"),
    nodes: join(dir, "nodes.json"),
    bundles: join(dir, "bundles.json"),
    adminToken: join(dir, "local-admin.token"),
    audit: join(dir, "audit.log"),
    config: join(dir, "server.json"),
  };
}

/* ------------------------------------------------------------------ *
 * server.json (§12.3)
 * ------------------------------------------------------------------ */
const section = <T extends z.ZodTypeAny>(schema: T): z.ZodEffects<T> =>
  z.preprocess((v) => v ?? {}, schema);

export const ServerConfigSchema = z
  .object({
    link: section(z
      .object({
        bind: z.string().min(3).default("0.0.0.0:9700"),
        maxConnections: z.number().int().min(1).default(LIMITS.maxConnections),
        maxConnectionsPerIp: z.number().int().min(1).default(LIMITS.maxConnectionsPerIp),
        preAuthTimeoutSec: z.number().int().min(1).default(10),
        frameMax: z.number().int().min(1024).default(65536),
        /** what a join bundle names as `srv`; default 127.0.0.1:<bound port> */
        publicAddress: z.string().regex(/^[^\s:]+:\d{1,5}$/, "host:port").optional(),
      })
      .strict()),
    status: section(z
      .object({
        enable: z.boolean().default(false),
        bind: z.string().min(3).default("127.0.0.1:9701"),
      })
      .strict()),
    bundle: section(z
      .object({ ttlSec: z.number().int().min(1).default(LIMITS.bundleTtlSec) })
      .strict()),
  })
  .strict();
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export function defaultServerConfig(): ServerConfig {
  return {
    link: {
      bind: "0.0.0.0:9700",
      maxConnections: LIMITS.maxConnections,
      maxConnectionsPerIp: LIMITS.maxConnectionsPerIp,
      preAuthTimeoutSec: 10,
      frameMax: 65536,
    },
    status: { enable: false, bind: "127.0.0.1:9701" },
    bundle: { ttlSec: LIMITS.bundleTtlSec },
  };
}

export function parseServerConfig(raw: unknown, path: string = "<server config>"): ServerConfig {
  const r = ServerConfigSchema.safeParse(raw);
  if (r.success) return r.data;
  const issues = r.error.issues
    .map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`)
    .join("; ");
  throw new FileError(`${path}: invalid server config — ${issues}`, path);
}

export async function loadServerConfig(path: string = serverPaths().config): Promise<ServerConfig> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const cfg = defaultServerConfig();
    // server.json holds no secrets; a service running as a dedicated user
    // must be able to read it (the data-dir files stay 0600)
    await writeFileAtomic(path, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o644 });
    return cfg;
  }
  return parseServerConfig(parseJsonStrict(text, path), path);
}

/* ------------------------------------------------------------------ *
 * files: identity, nodes, bundles, admin token
 * ------------------------------------------------------------------ */
interface KeyFile { priv: string; pub: string }

interface DiskNode {
  roles: NodeRole[];
  pub: string;
  createdAt: number;
  lastSeen: number;
  revoked: boolean;
  remoteVersion?: string;
  capabilities?: Record<string, unknown>;
}

interface DiskBundle {
  nodeId: string;
  roles: NodeRole[];
  tokenHash: string;
  exp: number;
  usedAt: number | null;
  createdAt: number;
}

export interface ServerIdentity {
  key: { priv: Buffer; pub: Buffer };
  pubB64: string;
  fingerprint: string;
  localAdminToken: string;
}

function ensureToken(path: string): string {
  try {
    const t = readFileSync(path, "utf8").trim();
    if (t) return t;
  } catch { /* create below */ }
  const t = randomBytes(24).toString("base64url");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${t}\n`, { mode: 0o600 });
  try { if (process.platform !== "win32") chmodSync(path, 0o600); } catch { /* ignore */ }
  return t;
}

/** load or create the server's static key + local-admin token (idempotent) */
export async function ensureServerIdentity(paths: ServerPaths): Promise<ServerIdentity> {
  mkdirSync(paths.dir, { recursive: true });
  let key: KeyFile;
  try {
    key = JSON.parse(readFileSync(paths.key, "utf8")) as KeyFile;
    if (!key.priv || !key.pub) throw new Error("incomplete key file");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !/incomplete/.test(String(err))) throw err;
    const { x25519Generate } = (await import("../runtime/noise.mjs")) as {
      x25519Generate(): { priv: Buffer; pub: Buffer };
    };
    const kp = x25519Generate();
    key = { priv: kp.priv.toString("base64"), pub: kp.pub.toString("base64") };
    await writeFileAtomic(paths.key, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
  }
  const localAdminToken = ensureToken(paths.adminToken);
  return {
    key: { priv: Buffer.from(key.priv, "base64"), pub: Buffer.from(key.pub, "base64") },
    pubB64: key.pub,
    fingerprint: fingerprintOf(key.pub),
    localAdminToken,
  };
}

function readJsonMap<T>(path: string): Record<string, T> {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, T> : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ *
 * bundle minting shared by init and the admin frame
 * ------------------------------------------------------------------ */
export function tokenHashOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface MintedBundle {
  bundle: string;
  bundleId: string;
  nodeId: string;
  roles: NodeRole[];
  /** unix seconds */
  exp: number;
}

export function buildBundle(o: {
  publicAddress: string;
  pubB64: string;
  nodeId: string;
  roles: NodeRole[];
  token: string;
  expSec: number;
}): { text: string; fp: string } {
  const fp = fingerprintOf(o.pubB64);
  return {
    text: encodeJoinBundle({
      v: 2, srv: o.publicAddress, pub: o.pubB64, fp,
      tok: o.token, nid: o.nodeId, roles: o.roles, exp: o.expSec,
    }),
    fp,
  };
}

export interface InitResult {
  dataDir: string;
  fingerprint: string;
  publicKey: string;
  localAdminToken?: string;
  adminBundle: string | null;
  adminNodeId: string | null;
  adminBundleExp: number | null;
  createdAdminBundle: boolean;
}

/** `rao server init` on the data directory. Idempotent: keys and the token
 *  are kept; an admin bundle is only minted while no admin node exists. */
export async function initServerData(
  dataDir: string,
  opts: { publicAddress?: string; adminNodeId?: string; ttlSec?: number } = {},
): Promise<InitResult> {
  const paths = serverPaths(dataDir);
  const id = await ensureServerIdentity(paths);
  const nodes = readJsonMap<DiskNode>(paths.nodes);
  const bundles = readJsonMap<DiskBundle>(paths.bundles);
  const hasAdmin = Object.values(nodes).some((n) => Array.isArray(n.roles) && n.roles.includes("admin"));
  let adminBundle: string | null = null;
  let adminBundleExp: number | null = null;
  let adminNodeId: string | null = null;
  let created = false;
  if (!hasAdmin && opts.adminNodeId) {
    if (!NODE_ID_PATTERN.test(opts.adminNodeId)) {
      throw new Error(`invalid admin nodeId: ${opts.adminNodeId}`);
    }
    const token = randomBytes(32).toString("base64url");
    const expSec = Math.floor(Date.now() / 1000) + (opts.ttlSec ?? LIMITS.bundleTtlSec);
    const bundleId = randomUUID();
    const built = buildBundle({
      publicAddress: opts.publicAddress ?? "127.0.0.1:9700",
      pubB64: id.pubB64, nodeId: opts.adminNodeId, roles: ["admin"], token, expSec,
    });
    bundles[bundleId] = {
      nodeId: opts.adminNodeId, roles: ["admin"], tokenHash: tokenHashOf(token),
      exp: expSec * 1000, usedAt: null, createdAt: Date.now(),
    };
    await writeFileAtomic(paths.bundles, `${JSON.stringify(bundles, null, 2)}\n`, { mode: 0o600 });
    adminBundle = built.text;
    adminBundleExp = expSec;
    adminNodeId = opts.adminNodeId;
    created = true;
  }
  return {
    dataDir,
    fingerprint: id.fingerprint,
    publicKey: id.pubB64,
    localAdminToken: id.localAdminToken,
    adminBundle,
    adminNodeId,
    adminBundleExp,
    createdAdminBundle: created,
  };
}

/* ------------------------------------------------------------------ *
 * running server
 * ------------------------------------------------------------------ */
type WrappedMsg = Record<string, unknown> & { goalId?: string };

interface NoiseSessionShape {
  send(plaintext: unknown): Record<string, unknown>;
  recv(frame: Record<string, unknown>): Buffer;
}

interface LedgerEntry {
  initiatorId: string;
  targetId: string;
  state: string;
  dispatchedMs: number;
  lastUpdateMs: number;
}

interface Conn {
  sock: Socket;
  peer: string;
  nodeId: string | null;
  roles: NodeRole[];
  session: NoiseSessionShape | null;
  confirmed: boolean;
  admin: boolean;
  sessionId: string | null;
  remoteVersion: string | null;
  caps: Record<string, unknown>;
  lastPongMs: number;
  confirmTimer?: NodeJS.Timeout;
  dead: boolean;
  send(obj: Record<string, unknown>): void;
}

interface PendingGoalAck {
  goalId: string;
  routeAckId: unknown;
  conn: Conn;
  timer: NodeJS.Timeout;
}

interface PendingAttach {
  goalId: string;
  routeAckId: unknown;
  conn: Conn;
  fromNodeId: string;
  target: string;
  timer: NodeJS.Timeout;
}

/** handshake-replay guard with a time window and a cap (§15.5) */
class ReplayGuard {
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly windowMs = LIMITS.handshakeReplayWindowMs,
    private readonly max = LIMITS.handshakeReplayMax,
  ) {}
  has(key: string): boolean {
    const exp = this.seen.get(key);
    if (exp === undefined) return false;
    if (exp < Date.now()) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }
  add(key: string): void {
    const now = Date.now();
    if (this.seen.size >= this.max) {
      for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
      if (this.seen.size >= this.max) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    this.seen.set(key, now + this.windowMs);
  }
}

class RegisterError extends Error {
  constructor(readonly code: ErrorCodeValue, message: string) {
    super(message);
  }
}

/** deliver a final frame and close: pause, write, end, backstop destroy
 *  (write() then destroy() can drop the frame — AGENTS.md §4) */
function hangUp(sock: Socket, lastLine?: string): void {
  try { sock.pause(); } catch { /* gone */ }
  if (lastLine !== undefined) {
    try { sock.write(lastLine); } catch { /* gone */ }
  }
  try { sock.end(); } catch { /* gone */ }
  setTimeout(() => {
    try { sock.destroy(); } catch { /* already gone */ }
  }, 1000).unref();
}

function validRoles(roles: unknown): roles is NodeRole[] {
  return Array.isArray(roles) && roles.length > 0 &&
    roles.every((r) => (ROLES as readonly string[]).includes(String(r)));
}

const MAX_LEDGER_ENTRIES = 500;
/** admin ops that only read state: successful calls are not audited */
const READ_ONLY_ADMIN_OPS = new Set([
  "overview", "dashboard", "nodes.list", "bundles.list", "goals.list", "audit.tail",
]);

export interface RegistryServerOptions {
  dataDir?: string;
  config?: {
    link?: Partial<ServerConfig["link"]>;
    status?: Partial<ServerConfig["status"]>;
    bundle?: Partial<ServerConfig["bundle"]>;
  };
  /** override link.bind host:port (tests) */
  host?: string;
  port?: number;
  noiseStatic?: { priv: Buffer; pub: Buffer } | null;
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  preAuthTimeoutMs?: number;
  confirmTimeoutMs?: number;
  goalAcceptWaitMs?: number;
  pingMs?: number;
  pongTimeoutMs?: number;
  /** bundles.create adminReqId dedupe window (default 10 min; tests shorten) */
  adminDedupeTtlMs?: number;
}

export class RegistryServer {
  readonly dataDir: string;
  readonly paths: ServerPaths;
  readonly config: ServerConfig;
  readonly noiseStatic: { priv: Buffer; pub: Buffer } | null;
  readonly pubB64: string;
  readonly fingerprint: string;
  readonly localAdminToken: string;
  readonly audit: AuditLog;
  readonly startedAt = Date.now();
  readonly seenEphemerals = new ReplayGuard();
  port = 0;
  private readonly nodes = new Map<string, { rec: DiskNode }>();
  private readonly bundles = new Map<string, DiskBundle>();
  private readonly conns = new Map<string, Conn>();
  private readonly ledger = new Map<string, LedgerEntry>();
  private readonly pendingGoalAcks = new Map<string, PendingGoalAck>();
  private readonly pendingAttaches = new Map<string, PendingAttach>();
  private readonly adminReqDedupe = new Map<string, { exp: number; data: unknown }>();
  private readonly adminDedupeTtlMs: number;
  private static readonly MAX_ADMIN_DEDUPE = 1000;
  private readonly liveSockets = new Set<Socket>();
  private readonly perIp = new Map<string, number>();
  private readonly maxConnections: number;
  private readonly maxConnectionsPerIp: number;
  private readonly preAuthTimeoutMs: number;
  private readonly confirmTimeoutMs: number;
  private readonly goalAcceptWaitMs: number;
  private readonly pingMs: number;
  private readonly pongTimeoutMs: number;
  private server: Server | null = null;
  private webServer: HttpServer | null = null;
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(opts: RegistryServerOptions = {}) {
    this.dataDir = opts.dataDir ?? join(raoStateDir(), "server");
    this.paths = serverPaths(this.dataDir);
    const base = defaultServerConfig();
    const baseBind = opts.config?.link?.bind ?? base.link.bind;
    const bindHost = opts.host ?? parseHost(baseBind);
    const bindPort = opts.port ?? (() => { const p = parsePort(baseBind); return p; })();
    this.config = {
      link: {
        ...base.link,
        ...(opts.config?.link ?? {}),
        bind: `${bindHost}:${bindPort}`,
      },
      status: { ...base.status, ...(opts.config?.status ?? {}) },
      bundle: { ...base.bundle, ...(opts.config?.bundle ?? {}) },
    };
    mkdirSync(this.paths.dir, { recursive: true });
    if (opts.noiseStatic) {
      this.noiseStatic = opts.noiseStatic;
    } else {
      this.noiseStatic = this.loadOrCreateKey();
    }
    this.pubB64 = this.noiseStatic?.pub.toString("base64") ?? "";
    this.fingerprint = this.pubB64 ? fingerprintOf(this.pubB64) : "";
    this.localAdminToken = ensureToken(this.paths.adminToken);
    this.audit = new AuditLog(this.paths.audit);
    this.maxConnections = opts.maxConnections ?? this.config.link.maxConnections;
    this.maxConnectionsPerIp = opts.maxConnectionsPerIp ?? this.config.link.maxConnectionsPerIp;
    this.preAuthTimeoutMs = opts.preAuthTimeoutMs ?? this.config.link.preAuthTimeoutSec * 1000;
    this.confirmTimeoutMs = opts.confirmTimeoutMs ?? LIMITS.linkConfirmTimeoutMs;
    this.goalAcceptWaitMs = opts.goalAcceptWaitMs ?? LIMITS.goalAcceptWaitMs;
    this.pingMs = opts.pingMs ?? LIMITS.serverPingMs;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? LIMITS.serverPongTimeoutMs;
    this.adminDedupeTtlMs = opts.adminDedupeTtlMs ?? 600_000;
    for (const [nid, rec] of Object.entries(readJsonMap<DiskNode>(this.paths.nodes))) {
      if (rec && typeof rec.pub === "string" && validRoles(rec.roles)) {
        this.nodes.set(nid, {
          rec: {
            ...rec,
            revoked: rec.revoked === true,
            createdAt: rec.createdAt ?? 0,
            lastSeen: rec.lastSeen ?? 0,
          },
        });
      }
    }
    for (const [bid, rec] of Object.entries(readJsonMap<DiskBundle>(this.paths.bundles))) {
      if (rec && typeof rec.tokenHash === "string" && validRoles(rec.roles)) {
        this.bundles.set(bid, rec);
      }
    }
  }

  private loadOrCreateKey(): { priv: Buffer; pub: Buffer } | null {
    try {
      const k = JSON.parse(readFileSync(this.paths.key, "utf8")) as KeyFile;
      if (k.priv && k.pub) {
        return { priv: Buffer.from(k.priv, "base64"), pub: Buffer.from(k.pub, "base64") };
      }
    } catch { /* create below */ }
    // synchronous creation: the constructor cannot await
    const priv = randomBytes(32);
    const pub = x25519PublicFromPrivate(priv) as Buffer;
    const key: KeyFile = { priv: priv.toString("base64"), pub: pub.toString("base64") };
    writeFileSync(this.paths.key, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600 });
    try { if (process.platform !== "win32") chmodSync(this.paths.key, 0o600); } catch { /* ignore */ }
    return { priv, pub };
  }

  /* -- persistence -------------------------------------------------------- */

  private persist(file: string, data: unknown, mode = 0o600): void {
    // synchronous on purpose: the files are tiny, and a minted bundle or a
    // revocation must survive a crash the moment the admin reply is sent
    const body = `${JSON.stringify(data, null, 2)}\n`;
    try {
      writeFileAtomicSync(file, body, { mode });
    } catch (err) {
      this.audit.write("persist_error", { file, error: String(err) });
    }
  }

  private persistNodes(): void {
    const out: Record<string, DiskNode> = {};
    for (const [nid, { rec }] of this.nodes) out[nid] = rec;
    this.persist(this.paths.nodes, out);
  }

  private persistBundles(): void {
    const out: Record<string, DiskBundle> = {};
    for (const [bid, b] of this.bundles) out[bid] = b;
    this.persist(this.paths.bundles, out);
  }

  /* -- directory ----------------------------------------------------------- */

  /** nodes as the server knows them, with live state */
  directory(): Array<Record<string, unknown>> {
    return [...this.nodes.entries()].map(([nid, { rec }]) => ({
      nodeId: nid,
      roles: rec.roles,
      online: this.conns.has(nid),
      peer: this.conns.get(nid)?.peer ?? "",
      capabilities: rec.capabilities ?? {},
    }));
  }

  nodesList(): Array<Record<string, unknown>> {
    return [...this.nodes.entries()].map(([nid, { rec }]) => ({
      nodeId: nid,
      roles: rec.roles,
      online: this.conns.has(nid),
      peer: this.conns.get(nid)?.peer ?? "",
      lastSeen: rec.lastSeen,
      revoked: rec.revoked === true,
      createdAt: rec.createdAt,
      remoteVersion: rec.remoteVersion ?? null,
      pubFingerprint: fingerprintOf(rec.pub),
      capabilities: rec.capabilities ?? {},
    }));
  }

  nodeAlive(nodeId: string): boolean {
    return this.conns.has(nodeId);
  }

  /* -- lifecycle ----------------------------------------------------------- */

  async start(portOverride?: number): Promise<number> {
    const wantPort = portOverride ?? parsePort(this.config.link.bind);
    const host = parseHost(this.config.link.bind);
    this.server = createServer((sock) => this.handleConnection(sock));
    await new Promise<void>((resolve, reject) => {
      const s = this.server!;
      s.once("error", reject);
      s.listen({ host, port: wantPort }, () => {
        s.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : wantPort;
    if (this.config.status.enable) {
      const [wh, wp] = splitHostPort(this.config.status.bind);
      void this.startWeb(wp, wh === "0.0.0.0", wh).catch(() => { /* status page optional */ });
    }
    this.pingTimer = setInterval(() => this.heartbeatTick(), this.pingMs);
    this.pingTimer.unref?.();
    this.audit.write("server_started", {
      version: RAO_VERSION, linkVersion: LINK_VERSION,
      bind: `${host}:${this.port}`, fingerprint: this.fingerprint,
    });
    return this.port;
  }

  stop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const conn of this.conns.values()) {
      try { conn.sock.destroy(); } catch { /* gone */ }
    }
    this.conns.clear();
    for (const t of this.pendingGoalAcks.values()) clearTimeout(t.timer);
    this.pendingGoalAcks.clear();
    for (const t of this.pendingAttaches.values()) clearTimeout(t.timer);
    this.pendingAttaches.clear();
    this.server?.close();
    this.server = null;
    this.webServer?.close();
    this.webServer = null;
    this.audit.write("server_stopped", { version: RAO_VERSION });
  }

  publicAddress(): string {
    return this.config.link.publicAddress ?? `127.0.0.1:${this.port}`;
  }

  private heartbeatTick(): void {
    const now = Date.now();
    for (const [nid, conn] of [...this.conns]) {
      if (now - conn.lastPongMs > this.pongTimeoutMs) {
        this.audit.write("node_offline", { nodeId: nid, reason: "no pong" });
        this.dropConn(conn);
        continue;
      }
      conn.send({ cmd: "ping", ts: now });
    }
  }

  private dropConn(conn: Conn): void {
    conn.dead = true;
    if (conn.confirmTimer) clearTimeout(conn.confirmTimer);
    if (conn.nodeId && this.conns.get(conn.nodeId) === conn) this.conns.delete(conn.nodeId);
    try { conn.sock.destroy(); } catch { /* gone */ }
  }

  private makeConn(sock: Socket, peer: string): Conn {
    const conn: Conn = {
      sock, peer, nodeId: null, roles: [], session: null, confirmed: false,
      admin: false, sessionId: null, remoteVersion: null, caps: {},
      lastPongMs: Date.now(), dead: false,
      send: (obj) => {
        if (conn.dead || sock.destroyed || sock.writableEnded) return;
        try {
          const line = conn.session
            ? JSON.stringify(conn.session.send(obj))
            : JSON.stringify(obj);
          sock.write(`${line}\n`);
        } catch {
          try { sock.destroy(); } catch { /* gone */ }
        }
      },
    };
    return conn;
  }

  private reject(conn: Conn, code: ErrorCodeValue, message: string): void {
    const line = `${JSON.stringify({ type: "error", code, message })}\n`;
    conn.dead = true;
    hangUp(conn.sock, line);
  }

  /* -- connections --------------------------------------------------------- */

  private handleConnection(sock: Socket): void {
    const peer = sock.remoteAddress ?? "?";
    const ip = peerKey(peer);
    const fromIp = this.perIp.get(ip) ?? 0;
    if (this.liveSockets.size >= this.maxConnections || fromIp >= this.maxConnectionsPerIp) {
      this.audit.write("connection_rejected", { peer, reason: "limit", total: this.liveSockets.size, fromIp });
      hangUp(sock, `${JSON.stringify({
        type: "error", code: ErrorCode.RateLimited, message: "too many connections",
      })}\n`);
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
    sock.setKeepAlive?.(true, 10000);

    const conn = this.makeConn(sock, peer);
    let preAuthDone = false;
    // 握手前超时：一次性守卫，注册握手完成即清除。注册之后不设任何空闲超时
    // （AGENTS.md §4.4）——活性的判定靠应用层 ping/pong。
    const preAuthGuard = setTimeout(() => {
      if (!preAuthDone && !conn.dead) {
        this.audit.write("connection_timeout", { peer });
        sock.destroy();
      }
    }, this.preAuthTimeoutMs);
    preAuthDone = false;

    attachLineReader(
      sock,
      () => (conn.nodeId === null && !conn.admin ? LIMITS.preAuthLineMax : LIMITS.lineMax),
      (raw) => {
        const line = raw.trim();
        if (!line || conn.dead || sock.destroyed) return;
        if (conn.admin) {
          let msg: WrappedMsg;
          try { msg = JSON.parse(line) as WrappedMsg; } catch { return; }
          this.handleAdmin(conn, msg);
          return;
        }
        if (conn.session && conn.nodeId !== null) {
          let frame: WrappedMsg;
          try { frame = JSON.parse(line) as WrappedMsg; } catch { return; }
          let msg: WrappedMsg;
          try {
            msg = JSON.parse(conn.session.recv(frame).toString("utf8")) as WrappedMsg;
          } catch {
            sock.destroy(); // tamper / replay: fail-closed
            return;
          }
          this.handleAuthenticated(conn, msg);
          return;
        }
        let msg: WrappedMsg;
        try { msg = JSON.parse(line) as WrappedMsg; } catch { return; }
        if (conn.nodeId === null) {
          this.handleFirstLine(conn, msg, () => {
            preAuthDone = true;
            clearTimeout(preAuthGuard);
          });
          return;
        }
        // should not be reachable (v2 links are always noisy)
        sock.destroy();
      },
      () => {
        this.audit.write("frame_too_large", { peer, nodeId: conn.nodeId });
        hangUp(sock, `${JSON.stringify({
          type: "error", code: ErrorCode.FrameTooLarge, message: "line too large",
        })}\n`);
      },
    );

    sock.on("close", () => {
      clearTimeout(preAuthGuard);
      if (conn.confirmTimer) clearTimeout(conn.confirmTimer);
      if (conn.nodeId && this.conns.get(conn.nodeId) === conn) {
        this.conns.delete(conn.nodeId);
        this.audit.write("node_disconnected", { nodeId: conn.nodeId });
      }
    });
    sock.on("error", () => {
      if (conn.nodeId && this.conns.get(conn.nodeId) === conn) {
        this.conns.delete(conn.nodeId);
      }
    });
  }

  private handleFirstLine(conn: Conn, msg: WrappedMsg, markRegistered: () => void): void {
    // local-admin: loopback + local-admin.token, then plaintext admin frames
    if (msg.cmd === "local-admin") {
      if (!isLoopbackAddress(conn.sock.remoteAddress) ||
          !tokenEquals(String(msg.token ?? ""), this.localAdminToken)) {
        this.audit.write("local_admin_denied", { peer: conn.peer });
        this.reject(conn, ErrorCode.RoleDenied, "local-admin is only accepted from loopback with the local token");
        return;
      }
      conn.admin = true;
      conn.confirmed = true;
      markRegistered();
      return;
    }
    if (msg.cmd !== "register") {
      this.reject(conn, ErrorCode.InvalidMessage, "register first");
      return;
    }
    // v2 only: v1 nodes (noise-ik-v1, no link field) get a stable refusal
    if (msg.link !== LINK_VERSION || msg.sec !== "noise-ik-v2") {
      const nodeId = typeof msg.nodeId === "string" ? msg.nodeId.slice(0, 64) : "?";
      this.audit.write("register_rejected", {
        nodeId, code: ErrorCode.LinkVersionUnsupported,
        link: msg.link ?? null, sec: msg.sec ?? null, peer: conn.peer,
      });
      this.reject(conn, ErrorCode.LinkVersionUnsupported,
        `rao-link/${LINK_VERSION} required (got link=${String(msg.link ?? "none")}, sec=${String(msg.sec ?? "none")})`);
      return;
    }
    const nid = typeof msg.nodeId === "string" ? msg.nodeId : "";
    if (!NODE_ID_PATTERN.test(nid)) {
      this.reject(conn, ErrorCode.InvalidMessage, "nodeId must match [A-Za-z0-9._-]{1,64}");
      return;
    }
    if (!this.noiseStatic) {
      this.reject(conn, ErrorCode.InternalError, "server has no static key");
      return;
    }
    let reg: { roles: NodeRole[]; caps: Record<string, unknown>; sessionId: string; version: string | null } | null = null;
    let res: { reply: { e?: string; pl?: string }; hs: unknown };
    try {
      res = noiseResponderHandshake(
        this.noiseStatic,
        `rao-node-link|v2|${nid}`,
        msg as unknown as Record<string, unknown>,
        this.seenEphemerals,
        (info: { payload: Buffer; initiatorStaticPub: Buffer }) => {
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(info.payload.toString("utf8")) as Record<string, unknown>;
          } catch {
            throw new RegisterError(ErrorCode.JoinBundleInvalid, "registration payload is not JSON");
          }
          const initiatorPub = info.initiatorStaticPub.toString("base64");
          const caps = payload.caps && typeof payload.caps === "object" && !Array.isArray(payload.caps)
            ? payload.caps as Record<string, unknown>
            : {};
          const version = typeof payload.version === "string" ? payload.version.slice(0, 32) : null;
          const now = Date.now();
          const existing = this.nodes.get(nid)?.rec;
          let roles: NodeRole[];
          if (existing && !existing.revoked) {
            // registered identity: the key must be the registered one
            if (existing.pub !== initiatorPub) {
              throw new RegisterError(ErrorCode.IdentityMismatch, `nodeId ${nid} is registered to another key`);
            }
            roles = existing.roles;
            existing.lastSeen = now;
            if (version) existing.remoteVersion = version;
            if (Object.keys(caps).length) existing.capabilities = caps;
            this.persistNodes();
          } else {
            // a revoked node with no bundle is turned away by name (§7.4)
            if (existing?.revoked) {
              const enroll = (payload.enroll as { token?: unknown } | undefined)?.token;
              if (typeof enroll !== "string" || enroll.length < 16) {
                throw new RegisterError(ErrorCode.NodeRevoked, `node ${nid} is revoked; re-enroll it with a fresh bundle`);
              }
            }
            // first registration — or a revoked node re-enrolling: the trust
            // is the bundle token, checked before anything changes on disk
            const b = this.checkBundle(payload, nid, now);
            roles = b.roles;
            b.rec.usedAt = now; // single use
            this.bundles.set(b.bundleId, b.rec);
            const createdAt = existing?.createdAt ?? now;
            this.nodes.set(nid, {
              rec: {
                roles, pub: initiatorPub, createdAt, lastSeen: now, revoked: false,
                ...(version ? { remoteVersion: version } : {}),
                ...(Object.keys(caps).length ? { capabilities: caps } : {}),
              },
            });
            this.persistBundles();
            this.persistNodes();
            this.audit.write(existing?.revoked ? "node_reenrolled" : "node_enrolled", {
              nodeId: nid, roles, bundleId: b.bundleId,
            });
          }
          const sessionId = randomUUID();
          reg = { roles, caps, sessionId, version };
          return Buffer.from(JSON.stringify({
            nodeId: nid,
            roles,
            serverVersion: RAO_VERSION,
            session: sessionId,
          }), "utf8");
        },
      ) as { reply: { e?: string; pl?: string }; hs: unknown };
    } catch (err) {
      const code: ErrorCodeValue = err instanceof RegisterError
        ? err.code
        : err instanceof NoiseError
          ? ErrorCode.FingerprintMismatch
          : ErrorCode.JoinBundleInvalid;
      this.audit.write("register_rejected", { nodeId: nid, code, reason: String((err as Error)?.message ?? err), peer: conn.peer });
      this.reject(conn, code, String((err as Error)?.message ?? err));
      return;
    }
    if (!reg) {
      this.reject(conn, ErrorCode.InternalError, "registration failed");
      return;
    }
    const r = reg as { roles: NodeRole[]; caps: Record<string, unknown>; sessionId: string; version: string | null };
    conn.nodeId = nid;
    conn.roles = r.roles;
    conn.caps = r.caps;
    conn.session = noiseSplit(res.hs, false);
    conn.sessionId = r.sessionId;
    conn.remoteVersion = r.version;
    // the handshake reply is the one plaintext frame after 'register'
    try {
      conn.sock.write(`${JSON.stringify({ type: "registered", ...res.reply })}\n`);
    } catch { /* gone */ }
    markRegistered();
    // §6.2: the connection must confirm with an encrypted frame within 5 s
    conn.confirmTimer = setTimeout(() => {
      if (!conn.confirmed && !conn.dead) {
        this.audit.write("confirm_timeout", { nodeId: nid, peer: conn.peer });
        try { conn.sock.destroy(); } catch { /* gone */ }
      }
    }, this.confirmTimeoutMs);
    conn.confirmTimer.unref?.();
  }

  /** consume a bundle token from the encrypted registration payload */
  private checkBundle(
    payload: Record<string, unknown>, nid: string, now: number,
  ): { bundleId: string; rec: DiskBundle; roles: NodeRole[] } {
    const enroll = payload.enroll as { token?: unknown } | undefined;
    const token = typeof enroll?.token === "string" ? enroll.token : "";
    if (token.length < 16) {
      throw new RegisterError(ErrorCode.JoinBundleInvalid, "node is not enrolled and presented no enrollment token");
    }
    const hash = tokenHashOf(token);
    for (const [bundleId, rec] of this.bundles) {
      if (rec.tokenHash !== hash) continue;
      if (rec.nodeId !== nid) {
        throw new RegisterError(ErrorCode.JoinBundleInvalid, "enrollment token is bound to another nodeId");
      }
      if (rec.usedAt !== null) {
        throw new RegisterError(ErrorCode.JoinTokenUsed, "enrollment token was already used");
      }
      if (rec.exp <= now) {
        throw new RegisterError(ErrorCode.JoinTokenExpired, "enrollment token has expired");
      }
      return { bundleId, rec: { ...rec }, roles: rec.roles };
    }
    throw new RegisterError(ErrorCode.JoinBundleInvalid, "enrollment token is unknown");
  }

  private handleAuthenticated(conn: Conn, msg: WrappedMsg): void {
    if (!conn.confirmed) {
      if (msg.cmd === "confirm" && typeof msg.session === "string" && msg.session === conn.sessionId) {
        if (conn.confirmTimer) clearTimeout(conn.confirmTimer);
        conn.confirmed = true;
        conn.lastPongMs = Date.now();
        const nid = conn.nodeId!;
        const prev = this.conns.get(nid);
        if (prev && prev !== conn) {
          // §6.2: only now does the old link learn it was replaced
          prev.send({ type: "replaced" });
          try { prev.sock.end(); } catch { /* gone */ }
          setTimeout(() => { try { prev.sock.destroy(); } catch { /* gone */ } }, 1000).unref?.();
        }
        this.conns.set(nid, conn);
        const rec = this.nodes.get(nid)?.rec;
        if (rec) {
          rec.lastSeen = Date.now();
          if (conn.remoteVersion) rec.remoteVersion = conn.remoteVersion;
          if (Object.keys(conn.caps).length) rec.capabilities = conn.caps;
          this.persistNodes();
        }
        conn.send({ type: "ready" });
        this.audit.write("node_online", {
          nodeId: nid, peer: conn.peer, version: conn.remoteVersion,
        });
        return;
      }
      // anything before a valid confirm ends the connection
      this.audit.write("confirm_rejected", { nodeId: conn.nodeId, peer: conn.peer });
      conn.sock.destroy();
      return;
    }
    const nid = conn.nodeId;
    if (nid) {
      const rec = this.nodes.get(nid)?.rec;
      if (rec) rec.lastSeen = Date.now();
    }
    if (msg.cmd === "ping") {
      conn.send({ type: "pong", ts: Date.now() });
      return;
    }
    if (msg.cmd === "pong") {
      conn.lastPongMs = Date.now();
      return;
    }
    if (msg.cmd === "admin") {
      this.handleAdmin(conn, msg);
      return;
    }
    if (msg.cmd === "list-nodes" || (typeof msg.cmd === "string" && msg.cmd.startsWith("route-"))) {
      this.handleRoute(conn, msg);
      return;
    }
    if (typeof msg.goalId === "string") {
      this.ledgerRoute(msg, nid ?? "");
      return;
    }
  }

  /* -- admin (§6.5) -------------------------------------------------------- */

  private replyAdmin(conn: Conn, adminReqId: unknown, ok: boolean, dataOrError: unknown): void {
    if (ok) conn.send({ type: "admin-reply", adminReqId, ok: true, data: dataOrError });
    else conn.send({ type: "admin-reply", adminReqId, ok: false, error: dataOrError });
  }

  private adminOverview(): Record<string, unknown> {
    return {
      version: RAO_VERSION, linkVersion: LINK_VERSION,
      fingerprint: this.fingerprint, publicKey: this.pubB64,
      nodes: this.nodes.size, online: this.conns.size,
      startedAt: this.startedAt, uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      dataDir: this.dataDir, bind: `${parseHost(this.config.link.bind)}:${this.port}`,
      publicAddress: this.publicAddress(),
    };
  }

  private adminBundles(): Array<Record<string, unknown>> {
    return [...this.bundles.entries()].map(([bundleId, b]) => ({
      bundleId, nodeId: b.nodeId, roles: b.roles, exp: Math.floor(b.exp / 1000),
      used: b.usedAt !== null, usedAt: b.usedAt, createdAt: b.createdAt,
    }));
  }

  private adminGoals(): Array<Record<string, unknown>> {
    return [...this.ledger.entries()].map(([goalId, e]) => ({
      goalId, initiatorId: e.initiatorId, targetId: e.targetId, state: e.state,
      dispatchedMs: e.dispatchedMs, lastUpdateMs: e.lastUpdateMs,
    }));
  }

  private handleAdmin(conn: Conn, msg: WrappedMsg): void {
    const op = String(msg.op ?? "");
    const adminReqId = msg.adminReqId;
    const actor = conn.admin ? "local-admin" : (conn.nodeId ?? "?");
    const allowed = conn.admin || conn.roles.includes("admin");
    if (!allowed) {
      this.audit.write("admin_denied", { op, nodeId: actor, reason: "role" });
      this.replyAdmin(conn, adminReqId, false, {
        code: ErrorCode.RoleDenied, message: "admin role required",
      });
      return;
    }
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
    // prune expired dedupe entries on every admin op; the map must not grow
    // forever as clients generate fresh adminReqIds
    const nowMs = Date.now();
    for (const [k, v] of this.adminReqDedupe) if (v.exp <= nowMs) this.adminReqDedupe.delete(k);
    // bundles.create is the one non-idempotent admin op: dedupe by adminReqId
    const dedupeKey = op === "bundles.create" && adminReqId !== undefined ? String(adminReqId) : null;
    if (dedupeKey) {
      const hit = this.adminReqDedupe.get(dedupeKey);
      if (hit && hit.exp > Date.now()) {
        this.audit.write("admin", { op, nodeId: actor, ok: true, adminReqId, deduped: true });
        this.replyAdmin(conn, adminReqId, true, hit.data);
        return;
      }
    }
    try {
      let data: unknown;
      switch (op) {
        case "overview":
          data = this.adminOverview();
          break;
        case "dashboard":
          // one read-only call for the Web admin page instead of five every
          // few seconds (and none of these successful reads is audited)
          data = {
            overview: this.adminOverview(),
            nodes: this.nodesList(),
            bundles: this.adminBundles(),
            goals: this.adminGoals(),
            audit: this.audit.tail(Number(params.n ?? 50)),
          };
          break;
        case "nodes.list":
          data = { nodes: this.nodesList() };
          break;
        case "nodes.revoke": {
          const nodeId = String(params.nodeId ?? "");
          const entry = this.nodes.get(nodeId);
          if (!entry) throw new AdminError(ErrorCode.DeviceNotFound, `no such node: ${nodeId}`);
          entry.rec.revoked = true;
          this.persistNodes();
          const live = this.conns.get(nodeId);
          if (live) {
            live.send({ type: "revoked" });
            this.conns.delete(nodeId);
            live.dead = true;
            try { live.sock.end(); } catch { /* gone */ }
            setTimeout(() => { try { live.sock.destroy(); } catch { /* gone */ } }, 500).unref?.();
          }
          this.audit.write("node_revoked", { nodeId, by: actor });
          data = { nodeId, revoked: true };
          break;
        }
        case "bundles.create": {
          const nodeId = String(params.nodeId ?? "");
          const roles = params.roles;
          const ttlSec = params.ttlSec === undefined ? this.config.bundle.ttlSec : Number(params.ttlSec);
          if (!NODE_ID_PATTERN.test(nodeId)) throw new AdminError(ErrorCode.InvalidMessage, "nodeId is not valid");
          if (!validRoles(roles)) throw new AdminError(ErrorCode.InvalidMessage, "roles must be a non-empty subset of execute, initiate, admin");
          if (!Number.isFinite(ttlSec) || ttlSec <= 0) throw new AdminError(ErrorCode.InvalidMessage, "ttlSec must be positive");
          const token = randomBytes(32).toString("base64url");
          const bundleId = randomUUID();
          const expSec = Math.floor(Date.now() / 1000 + ttlSec);
          const built = buildBundle({
            publicAddress: this.publicAddress(), pubB64: this.pubB64,
            nodeId, roles, token, expSec,
          });
          this.bundles.set(bundleId, {
            nodeId, roles, tokenHash: tokenHashOf(token), exp: expSec * 1000,
            usedAt: null, createdAt: Date.now(),
          });
          this.persistBundles();
          this.audit.write("bundle_created", { bundleId, nodeId, roles, by: actor });
          data = { bundle: built.text, bundleId, nodeId, roles, exp: expSec };
          if (dedupeKey) {
            this.adminReqDedupe.set(dedupeKey, { exp: Date.now() + this.adminDedupeTtlMs, data });
            while (this.adminReqDedupe.size > RegistryServer.MAX_ADMIN_DEDUPE) {
              const oldest = this.adminReqDedupe.keys().next().value;
              if (oldest === undefined) break;
              this.adminReqDedupe.delete(oldest);
            }
          }
          break;
        }
        case "bundles.list":
          data = { bundles: this.adminBundles() };
          break;
        case "bundles.revoke": {
          const bundleId = String(params.bundleId ?? "");
          const b = this.bundles.get(bundleId);
          if (!b) throw new AdminError(ErrorCode.InvalidMessage, `no such bundle: ${bundleId}`);
          if (b.usedAt !== null) throw new AdminError(ErrorCode.InvalidMessage, "bundle was already used");
          this.bundles.delete(bundleId);
          this.persistBundles();
          this.audit.write("bundle_revoked", { bundleId, by: actor });
          data = { bundleId, revoked: true };
          break;
        }
        case "goals.list":
          data = { goals: this.adminGoals() };
          break;
        case "audit.tail":
          data = { lines: this.audit.tail(Number(params.n ?? 50)) };
          break;
        default:
          throw new AdminError(ErrorCode.InvalidMessage, `unknown admin op: ${op || "(none)"}`);
      }
      // polling read-only ops must not flood the audit log; mutations are
      // still audited, and failures/denials are audited below
      if (!READ_ONLY_ADMIN_OPS.has(op)) {
        this.audit.write("admin", { op, nodeId: actor, ok: true, adminReqId: adminReqId ?? null });
      }
      this.replyAdmin(conn, adminReqId, true, data);
    } catch (err) {
      const code = err instanceof AdminError ? err.code : ErrorCode.InternalError;
      this.audit.write("admin", { op, nodeId: actor, ok: false, error: String((err as Error)?.message ?? err) });
      this.replyAdmin(conn, adminReqId, false, { code, message: String((err as Error)?.message ?? err) });
    }
  }

  /* -- routing (§6.4) ------------------------------------------------------ */

  private ledgerPut(gid: string, entry: LedgerEntry): void {
    this.ledger.delete(gid);
    this.ledger.set(gid, entry);
    while (this.ledger.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.ledger.keys().next().value;
      if (oldest === undefined) break;
      this.ledger.delete(oldest);
    }
  }

  private ack(conn: Conn, routeAckId: unknown, accepted: boolean, extra: Record<string, unknown> = {}): void {
    conn.send({ type: "route-ack", routeAckId, accepted, ...extra });
  }

  private sendToConn(conn: Conn, frame: Record<string, unknown>): boolean {
    if (conn.dead || conn.sock.destroyed || conn.sock.writableEnded) return false;
    conn.send(frame);
    return !conn.sock.destroyed;
  }

  private handleRoute(conn: Conn, msg: WrappedMsg): void {
    const cmd = msg.cmd as string;
    const nodeId = conn.nodeId ?? "";
    const routeAckId = msg.routeAckId;
    // list-nodes carries the directory with host/user/workspace caps: only
    // nodes allowed to dispatch (or administer the server via admin frames)
    // may read it. An execute-only node gets ROLE_DENIED.
    if (cmd === "list-nodes") {
      if (!conn.roles.includes("initiate") && !conn.roles.includes("admin")) {
        this.audit.write("route_denied", { cmd, nodeId, reason: "initiate role required" });
        this.ack(conn, routeAckId, false, { code: ErrorCode.RoleDenied, reason: "initiate role required" });
        return;
      }
      conn.send({ type: "node-list", routeAckId, nodes: this.directory() });
      return;
    }
    if (!conn.roles.includes("initiate")) {
      this.audit.write("route_denied", { cmd, nodeId, reason: "initiate role required" });
      this.ack(conn, routeAckId, false, { code: ErrorCode.RoleDenied, reason: "initiate role required" });
      return;
    }
    if (cmd === "route-goal") {
      const target = String(msg.target ?? "");
      const goal = (msg.goal && typeof msg.goal === "object" ? msg.goal : null) as Record<string, unknown> | null;
      const gid = typeof goal?.goalId === "string" ? goal.goalId : "";
      if (!target || !goal || !gid) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.InvalidMessage, reason: "target and goal.goalId required" });
        return;
      }
      const existing = this.ledger.get(gid);
      if (existing && (existing.initiatorId !== nodeId || existing.targetId !== target)) {
        this.audit.write("route_denied", { cmd, nodeId, goalId: gid, reason: "GOAL_CONFLICT" });
        this.ack(conn, routeAckId, false, { code: ErrorCode.GoalConflict, reason: "goalId belongs to another initiator or target" });
        return;
      }
      const targetRec = this.nodes.get(target)?.rec;
      if (!targetRec || targetRec.revoked) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `unknown target ${target}` });
        return;
      }
      if (!targetRec.roles.includes("execute")) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.TargetNotExecutor, reason: `${target} is not an executor` });
        return;
      }
      const targetConn = this.conns.get(target);
      if (!targetConn) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${target} is offline` });
        return;
      }
      const hop = Number(goal.hopBudget ?? 2);
      if (!(hop > 0)) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.HopBudgetExceeded, reason: "hop budget exhausted" });
        return;
      }
      const now = Date.now();
      if (!existing) {
        this.ledgerPut(gid, {
          initiatorId: nodeId, targetId: target, state: "dispatched",
          dispatchedMs: now, lastUpdateMs: now,
        });
      }
      const envelope = {
        ...goal,
        initiatorId: nodeId,
        provenance: [...(Array.isArray(goal.provenance) ? goal.provenance as string[] : []), nodeId],
        hopBudget: hop - 1,
      };
      const prevPending = this.pendingGoalAcks.get(gid);
      if (prevPending) {
        // a duplicate route-goal for the same goal: the earlier caller gets
        // "queued" and the new one waits for the executor's answer
        clearTimeout(prevPending.timer);
        this.pendingGoalAcks.delete(gid);
        this.ack(prevPending.conn, prevPending.routeAckId, true, { goalId: gid, target });
      }
      const pending: PendingGoalAck = {
        goalId: gid, routeAckId, conn,
        timer: setTimeout(() => {
          if (this.pendingGoalAcks.get(gid) === pending) {
            this.pendingGoalAcks.delete(gid);
            // §6.4.3: no answer in 3 s means queued, the v1 semantics
            this.ack(conn, routeAckId, true, { goalId: gid, target });
          }
        }, this.goalAcceptWaitMs),
      };
      pending.timer.unref?.();
      this.pendingGoalAcks.set(gid, pending);
      if (!this.sendToConn(targetConn, { cmd: "goal", goal: envelope })) {
        clearTimeout(pending.timer);
        this.pendingGoalAcks.delete(gid);
        this.ledger.delete(gid);
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${target} link write failed` });
      }
      return;
    }
    if (cmd === "route-steer" || cmd === "route-cancel") {
      const gid = String(msg.goalId ?? "");
      const entry = this.ledger.get(gid);
      if (!entry) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.GoalNotFound, reason: `unknown goalId ${gid}` });
        return;
      }
      if (entry.initiatorId !== nodeId) {
        this.audit.write("route_denied", { cmd, nodeId, goalId: gid, reason: "not the initiator" });
        this.ack(conn, routeAckId, false, { code: ErrorCode.RoleDenied, reason: "not your goal" });
        return;
      }
      const targetConn = this.conns.get(entry.targetId);
      if (!targetConn) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${entry.targetId} is offline` });
        return;
      }
      const payload = cmd === "route-cancel"
        ? { type: "cancel", reason: String(msg.reason ?? "user requested") }
        : (msg.payload ?? {});
      if (!this.sendToConn(targetConn, { cmd: "inject", goalId: gid, payload, ack: msg.ack, initiatorId: nodeId })) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${entry.targetId} link write failed` });
        return;
      }
      this.ack(conn, routeAckId, true, { goalId: gid, target: entry.targetId });
      return;
    }
    if (cmd === "route-status") {
      const gid = String(msg.goalId ?? "");
      const entry = this.ledger.get(gid);
      if (!entry) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.GoalNotFound, reason: `unknown goalId ${gid}` });
        return;
      }
      if (entry.initiatorId !== nodeId && entry.targetId !== nodeId) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.RoleDenied, reason: "not your goal" });
        return;
      }
      const targetConn = this.conns.get(entry.targetId);
      if (!targetConn) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${entry.targetId} is offline` });
        return;
      }
      if (!this.sendToConn(targetConn, { cmd: "status", goalId: gid, initiatorId: nodeId })) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${entry.targetId} link write failed` });
        return;
      }
      this.ack(conn, routeAckId, true, { goalId: gid, target: entry.targetId });
      return;
    }
    if (cmd === "route-attach") {
      const gid = String(msg.goalId ?? "");
      const entry = this.ledger.get(gid);
      if (entry && entry.initiatorId !== nodeId) {
        this.audit.write("route_denied", { cmd, nodeId, goalId: gid, reason: "not the initiator" });
        this.ack(conn, routeAckId, false, { code: ErrorCode.GoalConflict, reason: "goal belongs to another initiator" });
        return;
      }
      const target = entry?.targetId ?? String(msg.target ?? "");
      if (!target) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.GoalNotFound, reason: "ledger has no entry and no target given" });
        return;
      }
      const targetConn = this.conns.get(target);
      if (!targetConn) {
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${target} is offline` });
        return;
      }
      if (entry) {
        if (!this.sendToConn(targetConn, { cmd: "attach", goalId: gid, initiatorId: nodeId })) {
          this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${target} link write failed` });
          return;
        }
        this.ack(conn, routeAckId, true, { goalId: gid, target });
        return;
      }
      // ledger lost (server restart): hold the ack until the executor's
      // `attached` proves who initiated the goal (§6.4.4)
      const pa: PendingAttach = {
        goalId: gid, routeAckId, conn, fromNodeId: nodeId, target,
        timer: setTimeout(() => {
          if (this.pendingAttaches.get(gid) === pa) {
            this.pendingAttaches.delete(gid);
            this.ack(conn, routeAckId, false, {
              code: ErrorCode.GoalNotFound, reason: "attach timeout: executor did not answer",
            });
          }
        }, 5000),
      };
      pa.timer.unref?.();
      this.pendingAttaches.set(gid, pa);
      if (!this.sendToConn(targetConn, { cmd: "attach", goalId: gid, initiatorId: nodeId })) {
        clearTimeout(pa.timer);
        this.pendingAttaches.delete(gid);
        this.ack(conn, routeAckId, false, { code: ErrorCode.NodeOffline, reason: `${target} link write failed` });
      }
      return;
    }
    this.ack(conn, routeAckId, false, { code: ErrorCode.MethodNotFound, reason: `unknown command ${cmd}` });
  }

  /** frames coming back from an executor (or answer frames from the target) */
  private ledgerRoute(frame: WrappedMsg, fromNodeId: string): void {
    const gid = typeof frame.goalId === "string" ? frame.goalId : undefined;
    if (!gid) return;
    const now = Date.now();
    const type = String(frame.type ?? "");
    const entry = this.ledger.get(gid);

    if (type === "attached") {
      this.handleAttached(frame, gid, fromNodeId, now);
      return;
    }
    if (type === "error") {
      const pa = this.pendingAttaches.get(gid);
      const paMatches = pa !== undefined && pa.target === fromNodeId;
      const entryMatches = entry !== undefined && entry.targetId === fromNodeId;
      // only the goal's target may fail a pending attach or forward an error;
      // any other authenticated node must not be able to disturb an attach
      if (paMatches) {
        clearTimeout(pa.timer);
        this.pendingAttaches.delete(gid);
        this.ack(pa.conn, pa.routeAckId, false, {
          code: typeof frame.code === "string" ? frame.code : ErrorCode.GoalNotFound,
          reason: String(frame.message ?? "unknown goalId"),
        });
      }
      if (entryMatches) {
        const initiator = this.conns.get(entry.initiatorId);
        if (initiator) this.sendToConn(initiator, frame);
      }
      if (!paMatches && !entryMatches) {
        this.audit.write("route_denied", {
          cmd: "error", nodeId: fromNodeId, goalId: gid, reason: "not the executor",
        });
      }
      return;
    }
    if (!entry) return;
    if (entry.targetId !== fromNodeId) {
      this.audit.write("route_denied", {
        cmd: type || "frame", nodeId: fromNodeId, goalId: gid, reason: "not the executor",
      });
      return;
    }
    entry.lastUpdateMs = now;
    if (type === "goal_accepted") {
      const pa = this.pendingGoalAcks.get(gid);
      if (pa) {
        clearTimeout(pa.timer);
        this.pendingGoalAcks.delete(gid);
        this.ack(pa.conn, pa.routeAckId, true, { goalId: gid, target: entry.targetId });
      }
      entry.state = "accepted";
    } else if (type === "goal_rejected") {
      const pa = this.pendingGoalAcks.get(gid);
      if (pa) {
        clearTimeout(pa.timer);
        this.pendingGoalAcks.delete(gid);
        this.ack(pa.conn, pa.routeAckId, false, {
          code: String(frame.code ?? ErrorCode.GoalInvalid),
          reason: String(frame.reason ?? "goal rejected by the executor"),
        });
      }
      this.ledger.delete(gid);
      this.audit.write("goal_rejected", {
        goalId: gid, nodeId: fromNodeId, code: String(frame.code ?? ""), reason: String(frame.reason ?? ""),
      });
      return;
    } else if (type === "goal_status") {
      entry.state = String(frame.status ?? entry.state);
    }
    const initiator = this.conns.get(entry.initiatorId);
    if (initiator) this.sendToConn(initiator, frame);
  }

  /** `attached` from an executor: forward, and rebuild a lost ledger entry
   *  only when the executor's initiatorId matches the attaching node */
  private handleAttached(frame: WrappedMsg, gid: string, fromNodeId: string, now: number): void {
    const initiatorId = typeof frame.initiatorId === "string" ? frame.initiatorId : "";
    const pa = this.pendingAttaches.get(gid);
    let entry = this.ledger.get(gid);
    if (entry) {
      if (entry.targetId !== fromNodeId || entry.initiatorId !== initiatorId) {
        this.audit.write("route_denied", {
          cmd: "attached", nodeId: fromNodeId, goalId: gid, reason: "ledger entry does not match",
        });
        return;
      }
    } else if (pa) {
      clearTimeout(pa.timer);
      this.pendingAttaches.delete(gid);
      if (pa.target !== fromNodeId || pa.fromNodeId !== initiatorId) {
        this.audit.write("route_denied", {
          cmd: "attached", nodeId: pa.fromNodeId, goalId: gid, reason: "initiator mismatch on ledger rebuild",
        });
        this.ack(pa.conn, pa.routeAckId, false, {
          code: ErrorCode.GoalConflict, reason: "attached initiator does not match the attaching node",
        });
        return;
      }
      this.ledgerPut(gid, {
        initiatorId: pa.fromNodeId, targetId: pa.target,
        state: String(frame.status ?? "running"), dispatchedMs: now, lastUpdateMs: now,
      });
      this.audit.write("ledger_rebuilt", { goalId: gid, initiatorId: pa.fromNodeId, targetId: pa.target });
      this.ack(pa.conn, pa.routeAckId, true, { goalId: gid, target: pa.target });
      entry = this.ledger.get(gid);
    } else {
      return;
    }
    if (entry) {
      entry.lastUpdateMs = now;
      const initiator = this.conns.get(entry.initiatorId);
      if (initiator) this.sendToConn(initiator, frame);
    }
  }

  /* -- read-only status page (optional; §10.3) ---------------------------- */

  webStatus(): Record<string, unknown> {
    return {
      registryVersion: RAO_VERSION,
      linkVersion: LINK_VERSION,
      fingerprint: this.fingerprint,
      nodes: [...this.nodes.entries()].map(([nid, { rec }]) => ({
        nodeId: nid, roles: rec.roles, online: this.conns.has(nid),
        lastSeen: rec.lastSeen, revoked: rec.revoked === true, remoteVersion: rec.remoteVersion ?? null,
      })),
      goals: [...this.ledger.entries()].map(([goalId, e]) => ({ goalId, ...e })),
    };
  }

  startWeb(port: number, bindPublic = false, host?: string): Promise<number> {
    const http = createHttpServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const url = (req.url ?? "/").split("?")[0];
      if (url === "/status") {
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify(this.webStatus()));
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(webPageHtml());
    });
    this.webServer = http;
    return new Promise((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, host ?? (bindPublic ? "0.0.0.0" : "127.0.0.1"), () => {
        resolve((http.address() as { port: number }).port);
      });
    });
  }
}

class AdminError extends Error {
  constructor(readonly code: ErrorCodeValue, message: string) {
    super(message);
  }
}

function peerKey(addr: string): string {
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

function splitHostPort(bind: string): [string, number] {
  const i = bind.lastIndexOf(":");
  if (i < 0) return [bind || "0.0.0.0", 9700];
  const portText = bind.slice(i + 1);
  // port 0 is a valid request ("any free port", tests): do not turn it
  // into the default with a truthiness fallback
  return [bind.slice(0, i) || "0.0.0.0", /^\d+$/.test(portText) ? Number(portText) : 9700];
}
const parseHost = (bind: string): string => splitHostPort(bind)[0];
const parsePort = (bind: string): number => splitHostPort(bind)[1];

/** read-only status page: metadata only, never goal bodies, tokens or keys */
export function webPageHtml(): string {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rao server</title>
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
</style>
</head>
<body>
<h1>rao server <span class="meta" id="ver"></span></h1>
<p class="meta">只读状态页 · 每 2s 轮询 /status</p>
<h2>节点 <span class="meta" id="nodeCount"></span></h2>
<table id="nodes"><thead><tr>
<th>nodeId</th><th>roles</th><th>在线</th><th>版本</th><th>最后活跃</th></tr></thead><tbody></tbody></table>
<h2>goal 台账 <span class="meta" id="goalCount"></span></h2>
<table id="goals"><thead><tr>
<th>goalId</th><th>发起者</th><th>目标</th><th>状态</th><th>派发时间</th><th>最后更新</th></tr></thead><tbody></tbody></table>
<script>
function fmt(ms) { return ms ? new Date(ms).toLocaleTimeString() : "-"; }
function cell(v) { var td = document.createElement("td"); td.textContent = String(v); return td; }
async function refresh() {
  try {
    const s = await (await fetch("/status")).json();
    document.getElementById("ver").textContent = "v" + s.registryVersion;
    const nb = document.querySelector("#nodes tbody");
    nb.textContent = "";
    for (const n of s.nodes) {
      const tr = document.createElement("tr");
      tr.appendChild(cell(n.nodeId));
      tr.appendChild(cell((n.roles || []).join(",")));
      tr.appendChild(cell(n.online ? "● 在线" : "○ 离线"));
      tr.appendChild(cell(n.remoteVersion || "-"));
      tr.appendChild(cell(fmt(n.lastSeen)));
      nb.appendChild(tr);
    }
    document.getElementById("nodeCount").textContent = "(" + s.nodes.length + ")";
    const gb = document.querySelector("#goals tbody");
    gb.textContent = "";
    for (const g of s.goals) {
      const tr = document.createElement("tr");
      tr.appendChild(cell(g.goalId));
      tr.appendChild(cell(g.initiatorId));
      tr.appendChild(cell(g.targetId));
      tr.appendChild(cell(g.state));
      tr.appendChild(cell(fmt(g.dispatchedMs)));
      tr.appendChild(cell(fmt(g.lastUpdateMs)));
      gb.appendChild(tr);
    }
    document.getElementById("goalCount").textContent = "(" + s.goals.length + ")";
  } catch { /* server unavailable */ }
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;
}
