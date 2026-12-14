/**
 * CoreService — what the rao core does, independent of how it is reached.
 *
 * Both front ends sit on this one object: the local API (CLI, UI) and MCP
 * over HTTP. That is the point of v2 (DESIGN-V2 §5, §9): one process per
 * machine owns the node identity, the link, the goals and their receipts,
 * so any number of MCP clients share one core instead of each holding a
 * link of its own. Nothing here knows about HTTP, SSE or MCP.
 *
 * P1 transition: executors are still reached over the v1 transports (SSH
 * devices from `legacy.devicesJson`, registry nodes over the v1 wire with
 * the v1 paired identity). rao-link/2 and the in-core executor replace them
 * in P2; the operations above the transport do not change.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DeviceRegistry, type DeviceRecord } from "../devices.js";
import { Orchestrator, RunStore, type GoalOrigin } from "../orchestrator.js";
import { OperationLedger } from "../ledger.js";
import { ErrorCode, LIMITS, PROTOCOL_VERSION, RaoError } from "../protocol.js";
import { RAO_VERSION } from "../version.js";
import { registryTokenPath, RegistryTransport } from "../registry/server.js";
import { buildNodeTransport } from "../transports/select.js";
import type { Transport } from "../orchestrator.js";
import { loadConfig, parseConfig, saveConfig, type CoreConfig } from "./config.js";
import { loadCredentials, saveCredentials, type Credentials } from "./credentials.js";
import { generateToken } from "./credentials.js";
import { loadEnvSnapshot, saveEnvSnapshot, type EnvHandover, type EnvSnapshot } from "./env.js";
import { EnvHandoverSchema } from "./env.js";
import { CORE_SERVICE } from "./instance.js";
import { FileError } from "./jsonfile.js";
import { Logger } from "./log.js";
import {
  NodeLink, registryNodeToRecord, type RegistryNodeInfo,
} from "./nodelink.js";
import { statePaths, type StatePaths } from "./paths.js";
import {
  CancelInputSchema, CollectInputSchema, DagInputSchema, DagStatusInputSchema,
  DispatchInputSchema, ReportsInputSchema, SteerInputSchema,
} from "./schemas.js";
import { cleanupState } from "./state.js";

const CLEANUP_INTERVAL_MS = 3_600_000;
const RECOVER_RETRY_MS = 5_000;

/** v1 settings that still mean something while the SSH transports exist */
const LegacySettingsSchema = z.object({
  transportMode: z.enum(["auto", "daemon", "spawn"]).optional(),
  rdaDir: z.string().min(1).optional(),
  registry: z.string().min(1).optional(),
  registryToken: z.string().min(1).optional(),
});

export interface CoreServiceOptions {
  configPath?: string;
  logger?: Logger;
  /** test seams: a link and/or a transport to use instead of the real ones */
  link?: NodeLink | null;
  transport?: Transport;
  recoveryBudgetMs?: number;
}

export class CoreService {
  readonly instanceId = randomUUID();
  readonly startedAt = Date.now();
  readonly paths: StatePaths;
  cfg: CoreConfig;
  readonly creds: Credentials;
  readonly log: Logger;
  readonly registry: DeviceRegistry;
  readonly orch: Orchestrator;
  readonly ledger: OperationLedger;
  readonly transport: Transport;
  link: NodeLink | null = null;
  /** the ports this instance listens on; set by the process layer after binding */
  ports: { local: number | null; mcp: number | null } = { local: null, mcp: null };
  draining = false;
  /** snapshot of the v1 devices.json this node still reads, if any */
  readonly legacySettings: z.infer<typeof LegacySettingsSchema>;

  private lastNodes: RegistryNodeInfo[] = [];
  private cleanupTimer: NodeJS.Timeout | null = null;
  private recoverTimer: NodeJS.Timeout | null = null;
  private drainPromise: Promise<void> | null = null;
  private readonly serverFingerprint: string | null;

  private constructor(parts: {
    paths: StatePaths;
    cfg: CoreConfig;
    creds: Credentials;
    log: Logger;
    registry: DeviceRegistry;
    transport: Transport;
    link: NodeLink | null;
    legacySettings: z.infer<typeof LegacySettingsSchema>;
    serverFingerprint: string | null;
    recoveryBudgetMs?: number;
  }) {
    this.paths = parts.paths;
    this.cfg = parts.cfg;
    this.creds = parts.creds;
    this.log = parts.log;
    this.registry = parts.registry;
    this.transport = parts.transport;
    this.link = parts.link;
    this.legacySettings = parts.legacySettings;
    this.serverFingerprint = parts.serverFingerprint;
    this.ledger = new OperationLedger({
      path: parts.paths.ledger,
      onPersistError: (err) => this.log.error("ledger write failed", { error: String(err) }),
    });
    this.orch = new Orchestrator({
      registry: parts.registry,
      transport: parts.transport,
      store: { goals: parts.paths.goals, reports: parts.paths.reports, dags: parts.paths.dags },
      recoveryBudgetMs: parts.recoveryBudgetMs,
      onPersistError: (err) => this.log.error("goal record write failed", { error: String(err) }),
    });
  }

  /* ------------------------------------------------------------------ *
   * construction
   * ------------------------------------------------------------------ */

  /** Load config and credentials, read the device directory, build the link
   *  and the transport. Throws FileError when the config or the v1 device
   *  file cannot be read: the core must not start on guesses. */
  static async create(opts: CoreServiceOptions = {}): Promise<CoreService> {
    const paths = statePaths();
    const cfg = await loadConfig(opts.configPath ?? paths.config);
    const creds = loadCredentials(paths.credentials);
    const log = opts.logger ?? new Logger({ file: paths.log });
    log.addSecret(creds.apiToken);
    log.addSecret(creds.mcpToken);

    /* -- devices: v1 devices.json while the SSH transports exist ---------- */
    const legacyPath = cfg.legacy.devicesJson ?? join(paths.coreDir, "no-legacy-devices.json");
    const registry = new DeviceRegistry(legacyPath, { mergeNodes: false });
    try {
      await registry.reload();
    } catch (err) {
      throw new FileError(
        `${legacyPath}: cannot be read — ${String((err as Error).message)}`,
        legacyPath,
      );
    }
    const legacy = LegacySettingsSchema.safeParse(registry.settings ?? {});
    if (!legacy.success) {
      throw new FileError(
        `${legacyPath}: invalid settings — ${legacy.error.issues.map((i) => i.message).join("; ")}`,
        legacyPath,
      );
    }
    const legacySettings = legacy.data;
    if (cfg.legacy.devicesJson && registry.listIds().length === 0 && !legacySettings.registry) {
      log.warn("legacy.devicesJson names no device and no registry", { path: cfg.legacy.devicesJson });
    }

    /* -- link: the v1 paired identity until `rao join` exists (P2) -------- */
    const endpoint = cfg.server.url ?? legacySettings.registry ?? null;
    let link: NodeLink | null = null;
    let serverFingerprint: string | null = creds.serverPub ?? null;
    if (opts.link !== undefined) {
      link = opts.link;
    } else if (endpoint) {
      const identity = legacyIdentity(paths.root);
      if (!identity.token) log.warn("no enrollment token: the link cannot register", { token: registryTokenPath() });
      log.addSecret(identity.token);
      if (identity.noiseKey) serverFingerprint = identity.noiseKey.masterPub;
      link = new NodeLink({
        endpoint,
        nodeId: identity.nodeId,
        token: identity.token,
        noiseKey: identity.noiseKey,
        onUnreachable: async () => {
          log.warn("server unreachable after repeated failed connects", { endpoint });
        },
      });
    }
    const fingerprint = serverFingerprint
      ? `sha256:${createHash("sha256").update(serverFingerprint).digest("hex").slice(0, 16)}`
      : null;

    /* -- transport --------------------------------------------------------- */
    const transport = opts.transport ?? buildNodeTransport(
      legacySettings,
      link ? new RegistryTransport(link) : null,
      { warn: (msg) => log.warn(msg) },
    );

    return new CoreService({
      paths, cfg, creds, log, registry, transport, link, legacySettings,
      serverFingerprint: fingerprint,
      recoveryBudgetMs: opts.recoveryBudgetMs,
    });
  }

  /* ------------------------------------------------------------------ *
   * lifecycle
   * ------------------------------------------------------------------ */

  /** Bring the node up: receipts of the previous core, the link, the goals
   *  it left behind, the cleanup interval. Returns what recovery picked up
   *  on its first pass. Never waits for the server: goals whose device is
   *  not in the directory yet are retried in the background. */
  async start(): Promise<void> {
    const receipts = await this.ledger.load();
    if (this.link) {
      const link = this.link;
      link.on("state", (s) => {
        this.log.info(`link ${s}`, { ...link.status() });
        if (s === "live") void this.nodesArrived();
      });
      link.start();
    }
    await this.cleanup();
    await this.recoverPass();
    if (receipts.loaded) this.log.info("receipts of the previous core loaded", receipts);
    this.cleanupTimer = setInterval(() => { void this.cleanup(); }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref?.();
    this.log.info("core started", {
      version: RAO_VERSION,
      node: this.nodeInfo().nodeId,
      roles: this.nodeInfo().roles,
      devices: this.registry.listIds().length,
    });
  }

  /** release everything without draining (tests, fatal startup errors) */
  async stop(): Promise<void> {
    this.link?.stop();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.cleanupTimer = this.recoverTimer = null;
    await this.ledger.flush();
    await this.log.flush();
  }

  /** Refuse new work from now on (CORE_DRAINING). The API calls this the
   *  moment `rao stop` asks, so a dispatch racing the drain is refused even
   *  while the owner of the process has not called drain() yet. */
  beginDrain(): void {
    this.draining = true;
    this.orch.draining = true;
  }

  /** Stop taking new work, let running goals finish (at most `timeoutMs`),
   *  cancel the rest, release the link. Resolves when the process may exit.
   *  Calling it again returns the same promise. (§15.4) */
  drain(timeoutMs = this.cfg.core.drainTimeoutSec * 1000): Promise<void> {
    if (!this.drainPromise) this.drainPromise = this.doDrain(timeoutMs);
    return this.drainPromise;
  }

  private async doDrain(timeoutMs: number): Promise<void> {
    this.beginDrain();
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
    const active = (): GoalRunLike[] =>
      [...this.orch.runs.values()].filter((r) => !r.isTerminal() || !r.finalized);
    const left = active().length;
    this.log.info("draining", { runningGoals: left, timeoutMs });
    const deadline = Date.now() + timeoutMs;
    while (active().length && Date.now() < deadline) await sleep(100);
    const running = active().filter((r) => !r.isTerminal());
    if (running.length) {
      this.log.warn("drain timeout: cancelling goals still running", { count: running.length });
      await Promise.all(running.map((r) => r.cancel("core stopping: drain timeout")));
    }
    // cancel waits for the executor itself; give the final records a moment
    const settle = Date.now() + 8_000;
    while (active().length && Date.now() < settle) await sleep(50);
    this.link?.stop();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    await this.ledger.flush();
    this.log.info("drained", { unfinished: active().length });
    await this.log.flush();
  }

  /** hourly: on-disk records, in-memory history, expired receipts (§15.5) */
  private async cleanup(): Promise<void> {
    try {
      const removed = await cleanupState(this.paths);
      if (removed.goalsRemoved.length || removed.dagsRemoved.length) {
        this.log.info("state cleaned up", {
          goals: removed.goalsRemoved.length, dags: removed.dagsRemoved.length,
        });
      }
    } catch (err) {
      this.log.error("state cleanup failed", { error: String(err) });
    }
    this.orch.sweep();
    this.ledger.sweep();
  }

  /** one restart-recovery pass. Goals whose device is not in the directory
   *  yet stay on disk and are retried until the recovery budget is over —
   *  a core that starts before its server answers must not declare every
   *  registry device gone. */
  private async recoverPass(): Promise<void> {
    if (this.draining) return;
    const overBudget = Date.now() - this.startedAt > this.orch.recoveryBudgetMs;
    try {
      const out = await this.orch.recover({ deferUnknown: !overBudget });
      if (out.resumed.length || out.failed.length || out.dagsInterrupted) {
        this.log.info("restart recovery", {
          resumed: out.resumed.length, failed: out.failed.length,
          dagsInterrupted: out.dagsInterrupted, unreadable: out.unreadable.length,
        });
      }
      if (out.unreadable.length) {
        this.log.warn("goal records this version cannot read were left alone", { goals: out.unreadable });
      }
      if (out.deferred.length && !this.recoverTimer) {
        this.log.info("waiting for the node directory before recovering", { goals: out.deferred.length });
        this.recoverTimer = setTimeout(() => {
          this.recoverTimer = null;
          void this.recoverPass();
        }, RECOVER_RETRY_MS);
        this.recoverTimer.unref?.();
      }
    } catch (err) {
      this.log.error("restart recovery failed", { error: String(err) });
    }
  }

  /* ------------------------------------------------------------------ *
   * node directory
   * ------------------------------------------------------------------ */

  /** ask the server for its directory and merge it into the device directory */
  async refreshNodes(): Promise<RegistryNodeInfo[]> {
    const link = this.link;
    if (!link) return [];
    const nodes = await link.listNodes(4000);
    // an empty answer from a link that is not up to date says nothing
    if (link.linkAlive()) {
      this.lastNodes = nodes;
      this.registry.setRegistryNodes(
        nodes.filter((n) => n.nodeId !== link.nodeId).map(registryNodeToRecord),
      );
    }
    return nodes;
  }

  private async nodesArrived(): Promise<void> {
    await this.refreshNodes();
    await this.recoverPass();
  }

  /** the server's directory; `stale` when there is a link and it could not be refreshed */
  async listNodes(): Promise<{ nodes: RegistryNodeInfo[]; stale: boolean }> {
    const fresh = await this.refreshNodes();
    const stale = this.link !== null && !this.link.linkAlive();
    return { nodes: fresh.length || !stale ? fresh : this.lastNodes, stale };
  }

  /** the devices this node can reach over SSH (transitional). The
   *  credential never leaves the core: `authConfigured` says whether one is
   *  set — v1's devices_list handed the password to the model. */
  async listDevices(): Promise<Array<Record<string, unknown>>> {
    return (await this.registry.describeAll(true)).map(({ auth, ...device }) => ({
      ...device,
      authConfigured: Boolean(auth?.password),
    }));
  }

  /** this machine's identity (GET /api/node) */
  nodeInfo(): Record<string, unknown> {
    const link = this.link;
    return {
      nodeId: link?.nodeId ?? this.cfg.node.name,
      name: this.cfg.node.name,
      roles: [...(link?.roles ?? this.cfg.node.roles)],
      server: {
        url: link?.endpoint ?? this.cfg.server.url,
        fingerprint: this.serverFingerprint,
        link: link?.status() ?? null,
      },
    };
  }

  /** GET /api/health — public: what an instance probe needs to decide */
  health(): Record<string, unknown> {
    const info = this.nodeInfo();
    return {
      service: CORE_SERVICE,
      instanceId: this.instanceId,
      version: RAO_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      roles: info.roles,
      nodeId: info.nodeId,
      draining: this.draining,
      ports: this.ports,
      link: (info.server as { link: unknown }).link,
    };
  }

  /* ------------------------------------------------------------------ *
   * config and tool environment
   * ------------------------------------------------------------------ */

  getConfig(): CoreConfig {
    return this.cfg;
  }

  /** PUT /api/config: a JSON merge patch. Saved only when the result is a
   *  valid config; the file name and key paths come back with a refusal. */
  async updateConfig(patch: unknown): Promise<{ config: CoreConfig; restartRequired: string[] }> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new RaoError(ErrorCode.InvalidMessage, "config must be a JSON object");
    }
    let next: CoreConfig;
    try {
      next = parseConfig(mergePatch(this.cfg, patch as Record<string, unknown>));
    } catch (err) {
      throw new RaoError(ErrorCode.InvalidMessage, (err as Error).message.replace(/^<config>: invalid config — /, ""));
    }
    await saveConfig(next);
    // structural compare: a re-parsed object may list its keys in another order
    const restartRequired = (["node", "server", "core", "legacy"] as const).filter(
      (k) => !isDeepStrictEqual(this.cfg[k], next[k]),
    );
    this.cfg = next;
    this.log.info("config updated", { restartRequired });
    return { config: next, restartRequired: [...restartRequired] };
  }

  async envSnapshot(): Promise<EnvSnapshot | null> {
    return loadEnvSnapshot(this.paths.env);
  }

  /** rotate one of the two local tokens. The running core is the only
   *  authority on what it accepts, so the change is made here and saved at
   *  once; the old value stops working with the next request. */
  async rotateToken(which: "api" | "mcp"): Promise<{ which: "api" | "mcp"; rotated: true }> {
    const key = which === "api" ? "apiToken" : "mcpToken";
    const next = generateToken();
    this.creds[key] = next;
    saveCredentials(this.creds, this.paths.credentials);
    this.log.addSecret(next);
    this.log.info(`${which} token rotated`);
    return { which, rotated: true };
  }

  /** POST /api/env/refresh: take the caller's PATH (and PATHEXT) */
  async envRefresh(handover: unknown): Promise<EnvSnapshot> {
    const r = EnvHandoverSchema.safeParse(handover);
    if (!r.success) {
      throw new RaoError(ErrorCode.InvalidMessage, `env: ${r.error.issues.map((i) => i.message).join("; ")}`);
    }
    return saveEnvSnapshot(r.data, this.paths.env);
  }

  /* ------------------------------------------------------------------ *
   * goals — the operations behind the local API and the MCP tools
   * ------------------------------------------------------------------ */

  private requireNotDraining(): void {
    if (this.draining) {
      throw new RaoError(
        ErrorCode.CoreDraining,
        "core is draining (stopping); retry after it has restarted",
        true,
      );
    }
  }

  /** remote_dispatch / POST /api/goals. `accepted` means queued, NOT completed. */
  async dispatch(
    operationId: string,
    input: unknown,
    origin: GoalOrigin | null = null,
  ): Promise<Record<string, unknown>> {
    const parsed = DispatchInputSchema.parse(input);
    this.requireNotDraining();
    return this.ledger.run(operationId, parsed, async () => {
      const dispatches = this.orch.dispatch(
        parsed.deviceIds,
        { protocol: PROTOCOL_VERSION, ...parsed.goal },
        origin,
      );
      return {
        status: "accepted" as const,
        goalIds: dispatches.map((d) => d.goalId),
        dispatches,
        note: "accepted = queued, NOT completed",
      };
    });
  }

  async dispatchDag(
    operationId: string,
    input: unknown,
    origin: GoalOrigin | null = null,
  ): Promise<Record<string, unknown>> {
    const parsed = DagInputSchema.parse(input);
    this.requireNotDraining();
    return this.ledger.run(operationId, parsed, async () => {
      const dag = this.orch.dispatchDag(parsed.nodes, parsed.edges, parsed.policy ?? "success", origin);
      return {
        status: "accepted" as const,
        dagId: dag.dagId,
        snapshot: dag.snapshot(),
      };
    });
  }

  /** remote_status: live snapshot, else the record on disk */
  async status(goalId: string): Promise<Record<string, unknown>> {
    const run = this.orch.getRun(goalId);
    if (run) return run.snapshot();
    const rec = await this.orch.lookup(goalId);
    if (!rec) throw new RaoError(ErrorCode.GoalNotFound, `no such goalId: ${goalId}`);
    return rec;
  }

  /** GET /api/goals: what is in memory — everything unfinished, and the
   *  finished goals of the last hour (up to 500). Older goals are asked for
   *  by id. */
  listGoals(filter: { state?: string; origin?: string } = {}): Array<Record<string, unknown>> {
    return [...this.orch.runs.values()]
      .filter((r) => !filter.state || (filter.state === "active"
        ? !r.isTerminal()
        : r.state === filter.state))
      .filter((r) => !filter.origin || r.origin?.client === filter.origin || r.origin?.session === filter.origin)
      .map((r) => r.snapshot(0))
      .sort((a, b) => Number(b.dispatchedMs) - Number(a.dispatchedMs));
  }

  /** every goal in memory that targets a device (remote_status by deviceId) */
  goalsForDevice(deviceId: string): Array<Record<string, unknown>> {
    return this.orch.runsForDevice(deviceId).map((r) => r.snapshot(20));
  }

  async steer(operationId: string, input: unknown): Promise<Record<string, unknown>> {
    const parsed = SteerInputSchema.parse(input);
    return this.ledger.run(operationId, parsed, async () => {
      const run = this.orch.getRun(parsed.goalId);
      if (!run) {
        const rec = await this.orch.lookup(parsed.goalId);
        if (!rec) throw new RaoError(ErrorCode.GoalNotFound, `no such goalId: ${parsed.goalId}`);
        // finished earlier, or swept from memory: nothing to steer
        return {
          status: "rejected" as const, accepted: false,
          goalId: parsed.goalId, state: rec.state, reason: "goal is not running",
        };
      }
      if (run.isTerminal()) {
        // terminal states are sticky: there is nothing to steer any more
        return {
          status: "rejected" as const, accepted: false,
          goalId: parsed.goalId, state: run.state, reason: "goal is not running",
        };
      }
      const accepted = await run.steer(parsed.message, parsed.askId, parsed.answer);
      return { status: "accepted" as const, accepted, goalId: parsed.goalId, state: run.state };
    });
  }

  async cancel(operationId: string, input: unknown): Promise<Record<string, unknown>> {
    const parsed = CancelInputSchema.parse(input);
    return this.ledger.run(operationId, parsed, async () => {
      const run = this.orch.getRun(parsed.goalId);
      if (!run) {
        const rec = await this.orch.lookup(parsed.goalId);
        if (!rec) throw new RaoError(ErrorCode.GoalNotFound, `no such goalId: ${parsed.goalId}`);
        // terminal states are sticky: cancelling a finished goal is a no-op
        return { status: "accepted" as const, cancelled: false, goalId: parsed.goalId, state: rec.state };
      }
      const cancelled = await run.cancel(parsed.reason ?? "user requested");
      return { status: "accepted" as const, cancelled, goalId: parsed.goalId, state: run.state };
    });
  }

  /** remote_collect. Over HTTP a request has a timeout, so the default wait
   *  is 25 s and what is still running comes back as `pending` (§9.2). */
  async collect(input: unknown): Promise<Record<string, unknown>> {
    const parsed = CollectInputSchema.parse(input);
    return this.orch.collect(parsed.goalIds, parsed.timeoutMs ?? LIMITS.collectDefaultWaitMs);
  }

  async dagStatus(dagId: string): Promise<Record<string, unknown>> {
    DagStatusInputSchema.parse({ dagId });
    const snap = await this.orch.dagSnapshot(dagId);
    if (!snap) throw new RaoError(ErrorCode.GoalNotFound, `no such dagId: ${dagId}`);
    return snap;
  }

  async reports(input: unknown): Promise<Record<string, unknown>> {
    const parsed = ReportsInputSchema.parse(input ?? {});
    const store = this.orch.runStore;
    switch (parsed.action ?? "list") {
      case "list":
        return { reports: await store.listReports() };
      case "get":
        if (!parsed.file) throw new RaoError(ErrorCode.InvalidMessage, "file required for action=get");
        return store.loadReport(parsed.file);
      case "diff": {
        if (!parsed.file || !parsed.fileB) {
          throw new RaoError(ErrorCode.InvalidMessage, "file and fileB required for action=diff");
        }
        const [a, b] = await Promise.all([store.loadReport(parsed.file), store.loadReport(parsed.fileB)]);
        return RunStore.diffReports(a, b);
      }
    }
  }

  /** redacted tail of the core log (GET /api/logs) */
  logs(tail = 200): string[] {
    return this.log.tailLines(tail);
  }
}

interface GoalRunLike {
  isTerminal(): boolean;
  finalized: boolean;
  cancel(reason: string): Promise<boolean>;
}

/** P1 transition — gone with `rao join` in P2. The link still registers
 *  with the v1 enrollment token (`master-token`) and the v1 paired key
 *  (`node-key.json`), under the machine's host name, on the v1 wire. */
function legacyIdentity(root: string): {
  nodeId: string;
  token: string;
  noiseKey: { priv: string; pub: string; masterPub: string; roles?: string[] } | null;
} {
  let token = "";
  try {
    token = readFileSync(registryTokenPath(), "utf8").trim();
  } catch { /* not enrolled */}
  let noiseKey: { priv: string; pub: string; masterPub: string; roles?: string[] } | null = null;
  try {
    const nk = JSON.parse(readFileSync(join(root, "node-key.json"), "utf8")) as {
      priv?: string; pub?: string; masterPub?: string; roles?: string[];
    };
    if (nk.priv && nk.pub && nk.masterPub) {
      noiseKey = { priv: nk.priv, pub: nk.pub, masterPub: nk.masterPub, roles: nk.roles };
    }
  } catch { /* plain link */}
  return { nodeId: hostname(), token, noiseKey };
}

/** RFC 7386 JSON merge patch: objects merge, everything else replaces,
 *  null removes (or sets a nullable key to null — the schema decides). */
function mergePatch(base: unknown, patch: Record<string, unknown>): unknown {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) &&
        out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
      out[k] = mergePatch(out[k], v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
