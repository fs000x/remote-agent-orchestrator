/**
 * CoreService — what the rao core does, independent of how it is reached.
 *
 * Both front ends sit on this one object: the local API (CLI, UI) and MCP
 * over HTTP. One process per machine owns the node identity, the link, the
 * goals, the operationId receipts and — when this node holds the `execute`
 * role — the executor that runs goals for other nodes.
 *
 * v2 (DESIGN-V2 §5, §9, §11): the only transport is the node link
 * (`rao-link/2`, NodeLink) and the only executor is this process. The
 * device directory is the server's node list.
 */
import { randomUUID } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DeviceRegistry, type DeviceRecord } from "../devices.js";
import { Orchestrator, RunStore, type GoalOrigin, type Transport } from "../orchestrator.js";
import { OperationLedger } from "../ledger.js";
import { ErrorCode, LIMITS, PROTOCOL_VERSION, RaoError } from "../protocol.js";
import { RAO_VERSION } from "../version.js";
import { loadConfig, parseConfig, saveConfig, type CoreConfig } from "./config.js";
import { loadCredentials, saveCredentials, generateToken, type Credentials } from "./credentials.js";
import { loadEnvSnapshot, saveEnvSnapshot, execEnvironment, type EnvHandover, type EnvSnapshot } from "./env.js";
import { EnvHandoverSchema } from "./env.js";
import { Executor } from "./executor.js";
import { ExecutorPolicy } from "./policy.js";
import { fingerprintOf, isExpired, parseJoinBundle } from "./join.js";
import { CORE_SERVICE } from "./instance.js";
import { FileError } from "./jsonfile.js";
import { Logger } from "./log.js";
import { NodeLink, RegistryTransport, registryNodeToRecord, type RegistryNodeInfo } from "./nodelink.js";
import { statePaths, type StatePaths } from "./paths.js";
import { cleanupState } from "./state.js";
import {
  CancelInputSchema, CollectInputSchema, DagInputSchema, DagStatusInputSchema,
  DispatchInputSchema, ReportsInputSchema, SteerInputSchema,
} from "./schemas.js";

const CLEANUP_INTERVAL_MS = 3_600_000;
const RECOVER_RETRY_MS = 5_000;

export interface CoreServiceOptions {
  /** state root (defaults to stateDir(): ~/.rao or RAO_STATE_DIR); tests
   *  run several cores in one process with one root each */
  root?: string;
  configPath?: string;
  logger?: Logger;
  /** test seams: a link and/or a transport to use instead of the real ones */
  link?: NodeLink | null;
  transport?: Transport;
  recoveryBudgetMs?: number;
}

/** the transport of a node that is not joined: every dispatch fails clearly */
class NoLinkTransport implements Transport {
  async openSession(): Promise<never> {
    throw new RaoError(
      ErrorCode.NodeOffline,
      "this node is not joined to a server; run `rao join <bundle>` first",
    );
  }
  async openResumeSession(): Promise<never> {
    throw new RaoError(ErrorCode.GoalNotFound, "no node link: the goal cannot be re-attached");
  }
  async steer(): Promise<boolean> {
    return false;
  }
  async goalEvents(): Promise<null> {
    return null;
  }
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
  transport: Transport;
  link: NodeLink | null = null;
  executor: Executor | null = null;
  /** the ports this instance listens on; set by the process layer after binding */
  ports: { local: number | null; mcp: number | null } = { local: null, mcp: null };
  draining = false;
  /** fingerprint of the pinned server key (shown by /api/node) */
  serverFingerprint: string | null;

  private lastNodes: RegistryNodeInfo[] = [];
  private cleanupTimer: NodeJS.Timeout | null = null;
  private recoverTimer: NodeJS.Timeout | null = null;
  private drainPromise: Promise<void> | null = null;

  private constructor(parts: {
    paths: StatePaths;
    cfg: CoreConfig;
    creds: Credentials;
    log: Logger;
    registry: DeviceRegistry;
    transport: Transport;
    link: NodeLink | null;
    executor: Executor | null;
    recoveryBudgetMs?: number;
  }) {
    this.paths = parts.paths;
    this.cfg = parts.cfg;
    this.creds = parts.creds;
    this.log = parts.log;
    this.registry = parts.registry;
    this.transport = parts.transport;
    this.link = parts.link;
    this.executor = parts.executor;
    // the executor built in create() closes over the initial link variable;
    // point it at the service's current link so /api/join relinks reach it
    if (this.executor) {
      this.executor.setSend((frame) => this.link?.sendFrame(frame) ?? false);
    }
    this.serverFingerprint = parts.creds.serverPub ? fingerprintOf(parts.creds.serverPub) : null;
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

  /** Load config and credentials and build the link, the executor and the
   *  transport. Throws FileError when the config cannot be read: the core
   *  must not start on guesses. */
  static async create(opts: CoreServiceOptions = {}): Promise<CoreService> {
    const paths = statePaths(opts.root);
    const cfg = await loadConfig(opts.configPath ?? paths.config);
    const creds = loadCredentials(paths.credentials);
    const log = opts.logger ?? new Logger({ file: paths.log });
    log.addSecret(creds.apiToken);
    log.addSecret(creds.mcpToken);
    log.addSecret(creds.priv);
    log.addSecret(creds.enrollToken);

    const registry = new DeviceRegistry();
    const nodeId = creds.nodeId ?? cfg.node.name;
    const roles = creds.roles ?? cfg.node.roles;
    const joined = Boolean(
      cfg.server.url && creds.nodeId && creds.priv && creds.pub && creds.serverPub,
    );

    /* -- executor (this node's execute role) ------------------------------ */
    let executor: Executor | null = null;
    if (opts.transport === undefined && roles.includes("execute")) {
      let env: NodeJS.ProcessEnv | null = null;
      try {
        const snap = await loadEnvSnapshot(paths.env);
        env = execEnvironment(snap, cfg.executor.env);
      } catch (err) {
        log.warn("env snapshot unreadable; executor uses the core's own environment", { error: String(err) });
      }
      const policy = new ExecutorPolicy(cfg.executor, nodeId);
      if (policy.misconfigured) {
        log.warn("executor.workspace.allow is empty: every goal this node receives will be rejected (WORKSPACE_DENIED)");
      }
      executor = new Executor({
        policy,
        execDir: paths.exec,
        send: (frame) => link?.sendFrame(frame) ?? false,
        log: (level, msg, fields) => log[level](msg, fields),
        env,
      });
    }
    if (executor) log.info("executor ready", { nodeId, allow: cfg.executor.workspace.allow });

    /* -- link (rao-link/2) ------------------------------------------------ */
    let link: NodeLink | null = null;
    if (opts.link !== undefined) {
      link = opts.link;
    } else if (joined) {
      const exec = executor;
      link = new NodeLink({
        endpoint: cfg.server.url!,
        nodeId: creds.nodeId!,
        noiseKey: {
          priv: creds.priv!, pub: creds.pub!,
          serverPub: creds.serverPub!, roles,
        },
        enrollToken: creds.enrollToken ?? null,
        caps: {
          host: hostname(),
          user: safeUser(),
          workspace: cfg.executor.workspace.default || cfg.executor.workspace.allow[0] || "",
          maxConcurrentGoals: cfg.executor.maxConcurrentGoals,
        },
        executor: exec ? { handleFrame: (msg) => exec.handleFrame(msg) } : null,
        // the one-time join token is discarded once the server accepted it
        onEnrolled: () => {
          if (!creds.enrollToken) return;
          delete creds.enrollToken;
          saveCredentials(creds, paths.credentials);
          log.info("node enrolled: one-time join token discarded");
        },
        onUnreachable: async () => {
          log.warn("server unreachable after repeated failed connects", { endpoint: cfg.server.url });
        },
      });
    }
    if (link) log.addSecret(creds.serverPub);

    const transport = opts.transport ?? (link ? new RegistryTransport(link) : new NoLinkTransport());

    return new CoreService({
      paths, cfg, creds, log, registry, transport, link, executor,
      recoveryBudgetMs: opts.recoveryBudgetMs,
    });
  }

  private nodeCaps(): Record<string, unknown> {
    return {
      host: hostname(),
      user: safeUser(),
      workspace: this.cfg.executor.workspace.default || this.cfg.executor.workspace.allow[0] || "",
      maxConcurrentGoals: this.cfg.executor.maxConcurrentGoals,
    };
  }

  private async buildExecutor(nodeId: string): Promise<Executor> {
    let env: NodeJS.ProcessEnv | null = null;
    try {
      const snap = await loadEnvSnapshot(this.paths.env);
      env = execEnvironment(snap, this.cfg.executor.env);
    } catch (err) {
      this.log.warn("env snapshot unreadable; executor uses the core's own environment", { error: String(err) });
    }
    const policy = new ExecutorPolicy(this.cfg.executor, nodeId);
    if (policy.misconfigured) {
      this.log.warn("executor.workspace.allow is empty: every goal this node receives will be rejected (WORKSPACE_DENIED)");
    }
    this.log.info("executor ready", { nodeId, allow: this.cfg.executor.workspace.allow });
    return new Executor({
      policy,
      execDir: this.paths.exec,
      send: (frame) => this.link?.sendFrame(frame) ?? false,
      log: (level, msg, fields) => this.log[level](msg, fields),
      env,
    });
  }

  /** apply executor config changes to the running executor without a restart
   *  (PUT /api/config and env refresh) */
  private async applyExecutorConfig(cfg: CoreConfig): Promise<void> {
    if (!this.executor) return;
    let env: NodeJS.ProcessEnv | null = null;
    try {
      const snap = await loadEnvSnapshot(this.paths.env);
      env = execEnvironment(snap, cfg.executor.env);
    } catch (err) {
      this.log.warn("env snapshot unreadable; executor uses the core's own environment", { error: String(err) });
    }
    const nodeId = this.link?.nodeId ?? this.creds.nodeId ?? cfg.node.name;
    const policy = new ExecutorPolicy(cfg.executor, nodeId);
    this.executor.reconfigure(policy, env);
    if (policy.misconfigured) {
      this.log.warn("executor.workspace.allow is empty: every goal this node receives will be rejected (WORKSPACE_DENIED)");
    }
    this.log.info("executor policy updated", { allow: cfg.executor.workspace.allow });
  }

  private buildLink(creds: Credentials, cfg: CoreConfig): NodeLink {
    return new NodeLink({
      endpoint: cfg.server.url!,
      nodeId: creds.nodeId!,
      noiseKey: {
        priv: creds.priv!, pub: creds.pub!,
        serverPub: creds.serverPub!, roles: creds.roles ?? cfg.node.roles,
      },
      enrollToken: creds.enrollToken ?? null,
      caps: this.nodeCaps(),
      executor: { handleFrame: (msg) => this.executor?.handleFrame(msg) },
      onEnrolled: () => {
        if (!creds.enrollToken) return;
        delete creds.enrollToken;
        saveCredentials(creds, this.paths.credentials);
        this.log.info("node enrolled: one-time join token discarded");
      },
      onUnreachable: async () => {
        this.log.warn("server unreachable after repeated failed connects", { endpoint: cfg.server.url });
      },
    });
  }

  /** POST /api/join: write the identity and server pin of a bundle, then
   *  bring the link up with them — no restart needed (DESIGN-V2 §9.1, §7). */
  async joinBundle(bundleText: string): Promise<Record<string, unknown>> {
    this.requireNotDraining();
    const bundle = parseJoinBundle(String(bundleText ?? ""));
    if (isExpired(bundle)) {
      throw new RaoError(ErrorCode.JoinTokenExpired, "this bundle has expired; ask for a new one");
    }
    if (this.executor && this.executor.runningIds().length) {
      throw new RaoError(
        ErrorCode.InvalidMessage,
        "this node is executing goals; wait for them to finish before joining again",
      );
    }
    const creds = this.creds;
    if (!creds.priv || !creds.pub || creds.nodeId !== bundle.nid) {
      // same nodeId re-enrolling keeps its key; a different identity gets a new one
      const { x25519Generate } = (await import("../runtime/noise.mjs")) as {
        x25519Generate(): { priv: Buffer; pub: Buffer };
      };
      const kp = x25519Generate();
      creds.priv = kp.priv.toString("base64");
      creds.pub = kp.pub.toString("base64");
      this.log.addSecret(creds.priv);
    }
    creds.nodeId = bundle.nid;
    creds.serverPub = bundle.pub;
    creds.roles = [...bundle.roles];
    creds.enrollToken = bundle.tok;
    saveCredentials(creds, this.paths.credentials);
    this.log.addSecret(creds.serverPub);
    this.cfg.node.name = bundle.nid;
    this.cfg.node.roles = [...bundle.roles];
    this.cfg.server.url = bundle.srv;
    await saveConfig(this.cfg, this.paths.config);
    await this.relink();
    this.log.info("joined server", { nodeId: bundle.nid, roles: bundle.roles, server: bundle.srv, fingerprint: bundle.fp });
    return {
      joined: true,
      nodeId: bundle.nid,
      roles: [...bundle.roles],
      server: bundle.srv,
      fingerprint: bundle.fp,
    };
  }

  /** swap the executor (if the role changed) and the link for new credentials */
  private async relink(): Promise<void> {
    this.link?.stop();
    const creds = this.creds;
    const cfg = this.cfg;
    const roles = creds.roles ?? cfg.node.roles;
    const nodeId = creds.nodeId ?? cfg.node.name;
    if (roles.includes("execute") && !this.executor) {
      this.executor = await this.buildExecutor(nodeId);
    } else if (!roles.includes("execute") && this.executor) {
      await this.executor.cancelAll("node is no longer an executor after re-join");
      this.executor = null;
    }
    this.serverFingerprint = creds.serverPub ? fingerprintOf(creds.serverPub) : null;
    const joined = Boolean(cfg.server.url && creds.nodeId && creds.priv && creds.pub && creds.serverPub);
    const link = joined ? this.buildLink(creds, cfg) : null;
    this.link = link;
    this.transport = link ? new RegistryTransport(link) : new NoLinkTransport();
    this.orch.transport = this.transport;
    if (link) {
      link.on("state", (s) => {
        this.log.info(`link ${s}`, { ...link.status() });
        if (s === "live") void this.nodesArrived();
      });
      link.start();
    } else {
      this.registry.setNodes([]);
    }
  }

  /** ANY /api/remote/<op>: forward an admin frame over the node link (§6.5) */
  async adminRemote(op: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.link) {
      throw new RaoError(ErrorCode.RoleDenied, "this node is not joined to a server");
    }
    const reply = await this.link.adminCall(op, params);
    if (!reply.ok) {
      throw new RaoError(
        (reply.error?.code ?? ErrorCode.InternalError) as never,
        reply.error?.message ?? "admin operation failed",
      );
    }
    return reply.data;
  }

  /* ------------------------------------------------------------------ *
   * lifecycle
   * ------------------------------------------------------------------ */

  async start(): Promise<void> {
    const receipts = await this.ledger.load();
    if (this.executor) {
      const rec = await this.executor.recover();
      if (rec.failed.length) {
        this.log.warn("goals left running by the previous core were failed", {
          goals: rec.failed, code: ErrorCode.ExecutorRestarted,
        });
      }
      if (rec.unreadable.length) {
        this.log.warn("execution records this version cannot read were left alone", { goals: rec.unreadable });
      }
    }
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
      joined: Boolean(this.link),
    });
  }

  async stop(): Promise<void> {
    this.link?.stop();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.cleanupTimer = this.recoverTimer = null;
    await this.executor?.flush();
    await this.ledger.flush();
    await this.log.flush();
  }

  /** refuse new work from now on (CORE_DRAINING) */
  beginDrain(): void {
    this.draining = true;
    this.orch.draining = true;
  }

  /** Stop taking new work, let running goals finish (at most `timeoutMs`),
   *  cancel the rest, release the link, flush, and resolve. (§15.4) */
  drain(timeoutMs = this.cfg.core.drainTimeoutSec * 1000): Promise<void> {
    if (!this.drainPromise) this.drainPromise = this.doDrain(timeoutMs);
    return this.drainPromise;
  }

  private async doDrain(timeoutMs: number): Promise<void> {
    this.beginDrain();
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
    const active = (): Array<{ isTerminal(): boolean; finalized: boolean; cancel(r: string): Promise<boolean> }> =>
      [...this.orch.runs.values()].filter((r) => !r.isTerminal() || !r.finalized);
    const execRunning = (): number => this.executor?.runningIds().length ?? 0;
    this.log.info("draining", { runningGoals: active().length, executing: execRunning(), timeoutMs });
    const deadline = Date.now() + timeoutMs;
    while ((active().length || execRunning()) && Date.now() < deadline) await sleep(100);
    const running = active().filter((r) => !r.isTerminal());
    if (running.length) {
      this.log.warn("drain timeout: cancelling goals still running", { count: running.length });
      await Promise.all(running.map((r) => r.cancel("core stopping: drain timeout")));
    }
    if (this.executor && execRunning()) {
      this.log.warn("drain timeout: cancelling goals executing on this node", { count: execRunning() });
      await this.executor.cancelAll("core stopping: drain timeout");
    }
    const settle = Date.now() + 8_000;
    while ((active().length || execRunning()) && Date.now() < settle) await sleep(50);
    this.link?.stop();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    await this.executor?.flush();
    await this.ledger.flush();
    this.log.info("drained", { unfinished: active().length, executing: execRunning() });
    await this.log.flush();
  }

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

  /** one restart-recovery pass; goals whose device is not in the directory
   *  yet stay on disk and are retried until the recovery budget is over */
  private async recoverPass(): Promise<void> {
    if (this.draining) return;
    const overBudget = Date.now() - this.startedAt > this.orch.recoveryBudgetMs;
    try {
      // a recovered goal's target is looked up in the directory: refresh it
      // first when the link is up (the target may have come online late)
      if (this.link?.linkAlive()) await this.refreshNodes();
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

  async refreshNodes(): Promise<RegistryNodeInfo[]> {
    const link = this.link;
    if (!link) return [];
    // list-nodes is role-gated on the server: only initiate/admin nodes may
    // read the directory; execute-only nodes must not trigger a denied call
    const roles = link.roles.length ? link.roles : (this.creds.roles ?? this.cfg.node.roles);
    if (!roles.includes("initiate") && !roles.includes("admin")) return [];
    const nodes = await link.listNodes(4000);
    // null = the server did not answer: keep the last known directory
    if (nodes && link.linkAlive()) {
      this.lastNodes = nodes;
      this.registry.setNodes(
        nodes.filter((n) => n.nodeId !== link.nodeId).map(registryNodeToRecord),
      );
    }
    return nodes ?? [];
  }

  private async nodesArrived(): Promise<void> {
    await this.refreshNodes();
    await this.recoverPass();
  }

  async listNodes(): Promise<{ nodes: RegistryNodeInfo[]; stale: boolean }> {
    const fresh = await this.refreshNodes();
    const stale = this.link !== null && !this.link.linkAlive();
    return { nodes: fresh.length || !stale ? fresh : this.lastNodes, stale };
  }

  async listDevices(): Promise<Array<Record<string, unknown>>> {
    // the directory is live: refresh before answering when the link is up
    if (this.link?.linkAlive()) await this.refreshNodes();
    const recs = await this.registry.describeAll();
    return recs.map(({ port, ...rest }) => {
      void port;
      return rest as unknown as Record<string, unknown>;
    });
  }

  /** this machine's identity (GET /api/node) */
  nodeInfo(): Record<string, unknown> {
    const link = this.link;
    return {
      nodeId: link?.nodeId ?? this.creds.nodeId ?? this.cfg.node.name,
      name: this.cfg.node.name,
      roles: [...(link?.roles ?? this.creds.roles ?? this.cfg.node.roles)],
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
      executor: this.executor
        ? { running: this.executor.runningIds().length, workspaceAllow: this.cfg.executor.workspace.allow }
        : null,
    };
  }

  /* ------------------------------------------------------------------ *
   * config and tool environment
   * ------------------------------------------------------------------ */

  getConfig(): CoreConfig {
    return this.cfg;
  }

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
    const prev = this.cfg;
    const restartRequired = (["node", "server", "core"] as const).filter(
      (k) => !isDeepStrictEqual(prev[k], next[k]),
    );
    this.cfg = next;
    if (!isDeepStrictEqual(prev.executor, next.executor)) await this.applyExecutorConfig(next);
    this.log.info("config updated", { restartRequired });
    return { config: next, restartRequired: [...restartRequired] };
  }

  async envSnapshot(): Promise<EnvSnapshot | null> {
    return loadEnvSnapshot(this.paths.env);
  }

  async rotateToken(which: "api" | "mcp"): Promise<{ which: "api" | "mcp"; rotated: true }> {
    const key = which === "api" ? "apiToken" : "mcpToken";
    const next = generateToken();
    this.creds[key] = next;
    saveCredentials(this.creds, this.paths.credentials);
    this.log.addSecret(next);
    this.log.info(`${which} token rotated`);
    return { which, rotated: true };
  }

  async envRefresh(handover: unknown): Promise<EnvSnapshot> {
    const r = EnvHandoverSchema.safeParse(handover);
    if (!r.success) {
      throw new RaoError(ErrorCode.InvalidMessage, `env: ${r.error.issues.map((i) => i.message).join("; ")}`);
    }
    const snap = await saveEnvSnapshot(r.data, this.paths.env);
    if (this.executor) await this.applyExecutorConfig(this.cfg);
    return snap;
  }

  /* ------------------------------------------------------------------ *
   * goals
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

  async dispatch(
    operationId: string,
    input: unknown,
    origin: GoalOrigin | null = null,
  ): Promise<Record<string, unknown>> {
    const parsed = DispatchInputSchema.parse(input);
    this.requireNotDraining();
    return this.ledger.run(operationId, parsed, async () => {
      if (this.link?.linkAlive()) await this.refreshNodes();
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

  async status(goalId: string): Promise<Record<string, unknown>> {
    const run = this.orch.getRun(goalId);
    if (run) return run.snapshot();
    const rec = await this.orch.lookup(goalId);
    if (!rec) throw new RaoError(ErrorCode.GoalNotFound, `no such goalId: ${goalId}`);
    return rec;
  }

  listGoals(filter: { state?: string; origin?: string } = {}): Array<Record<string, unknown>> {
    return [...this.orch.runs.values()]
      .filter((r) => !filter.state || (filter.state === "active"
        ? !r.isTerminal()
        : r.state === filter.state))
      .filter((r) => !filter.origin || r.origin?.client === filter.origin || r.origin?.session === filter.origin)
      .map((r) => r.snapshot(0))
      .sort((a, b) => Number(b.dispatchedMs) - Number(a.dispatchedMs));
  }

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
        return {
          status: "rejected" as const, accepted: false,
          goalId: parsed.goalId, state: rec.state, reason: "goal is not running",
        };
      }
      if (run.isTerminal()) {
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
        return { status: "accepted" as const, cancelled: false, goalId: parsed.goalId, state: rec.state };
      }
      const cancelled = await run.cancel(parsed.reason ?? "user requested");
      return { status: "accepted" as const, cancelled, goalId: parsed.goalId, state: run.state };
    });
  }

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

  logs(tail = 200): string[] {
    return this.log.tailLines(tail);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function safeUser(): string {
  try { return userInfo().username; } catch { return ""; }
}

/** RFC 7386 JSON merge patch: objects merge, null deletes a key, everything
 *  else replaces (arrays included). */
function mergePatch(base: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: Record<string, unknown> =
    base && typeof base === "object" && !Array.isArray(base)
      ? { ...(base as Record<string, unknown>) }
      : {};
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}
