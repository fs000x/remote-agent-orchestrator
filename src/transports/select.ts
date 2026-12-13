/**
 * Transport selection for the SSH transports (v1 "transportMode").
 *
 * Transitional: both go away with the SSH transport in v2 P2, when the
 * executor runs inside the core over rao-link/2. Until then the core has to
 * reach v1 devices the way the v1 MCP server did — with one difference that
 * matters for a long-lived process, see AutoSshTransport.
 */
import { ErrorCode, RaoError, type DispatchedGoal, type RaoEvent } from "../protocol.js";
import type { DeviceRecord } from "../devices.js";
import type { GoalChannel, Transport } from "../orchestrator.js";
import { SshTransport } from "./ssh.js";
import { SshDaemonTransport } from "./sshDaemon.js";
import { MultiTransport, type RegistryTransport } from "../registry/server.js";

const PROBE_TTL_MS = 5 * 60_000;

/** what AutoSshTransport needs of either SSH transport (tests pass fakes) */
export interface SshLike extends Transport {
  provision(device: DeviceRecord): Promise<unknown>;
}

export interface AutoSshOptions {
  /** called when a device falls back to spawn mode */
  warn?: (msg: string) => void;
  /** clock (tests) */
  now?: () => number;
  /** how long a failed daemon probe keeps a device on spawn mode (tests) */
  probeTtlMs?: number;
}

/**
 * "auto" for a process that stays up.
 *
 * v1 probed the daemon once per process and fell back to spawn mode for the
 * rest of it — fine for an MCP server that lives one session, wrong for a
 * core: a device that is offline when the core starts (laptop waking before
 * Wi-Fi) would pin the core to spawn mode for good, and spawn sessions
 * cannot be re-attached, which is what restart recovery needs.
 *
 * Here the decision is made per device and expires: the daemon transport is
 * the default, a failed provision switches that device to spawn for
 * PROBE_TTL_MS, then the daemon is tried again.
 */
export class AutoSshTransport implements Transport {
  private readonly spawnUntil = new Map<string, number>();
  /** which transport each open goal uses (steer and reconcile must agree) */
  private readonly mode = new Map<string, "daemon" | "spawn">();
  private readonly now: () => number;
  private readonly probeTtlMs: number;

  constructor(
    private readonly daemon: SshLike,
    private readonly spawn: SshLike,
    private readonly opts: AutoSshOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.probeTtlMs = opts.probeTtlMs ?? PROBE_TTL_MS;
  }

  private useSpawn(device: DeviceRecord): boolean {
    const until = this.spawnUntil.get(device.id) ?? 0;
    if (until > this.now()) return true;
    this.spawnUntil.delete(device.id);
    return false;
  }

  async provision(device: DeviceRecord): Promise<unknown> {
    if (this.useSpawn(device)) return { mode: "spawn", restarted: false };
    try {
      return await this.daemon.provision(device);
    } catch (err) {
      // the device itself is unreachable: spawn would fail identically, and
      // the goal should fail fast instead of the device losing attachability
      if (err instanceof RaoError && err.details?.unreachable) throw err;
      // reachable, but the daemon could not be ensured: the v1 fallback,
      // scoped to this device for a while
      this.spawnUntil.set(device.id, this.now() + this.probeTtlMs);
      this.opts.warn?.(
        `daemon unavailable on ${device.id}, using spawn mode for a while: ${String((err as Error).message)}`,
      );
      return { mode: "spawn", restarted: false, reason: String((err as Error).message) };
    }
  }

  async openSession(
    goalId: string,
    device: DeviceRecord,
    goal: DispatchedGoal,
  ): Promise<GoalChannel> {
    if (this.useSpawn(device)) {
      this.mode.set(goalId, "spawn");
      return this.spawn.openSession(goalId, device, goal);
    }
    this.mode.set(goalId, "daemon");
    return this.daemon.openSession(goalId, device, goal);
  }

  /** only the daemon can re-attach; a spawn-mode goal is gone with its session */
  canResume(device: DeviceRecord): boolean {
    return !this.useSpawn(device) && typeof this.daemon.openResumeSession === "function";
  }

  async openResumeSession(goalId: string, device: DeviceRecord): Promise<GoalChannel> {
    const attach = this.daemon.openResumeSession;
    if (!this.useSpawn(device) && attach) {
      this.mode.set(goalId, "daemon");
      return attach.call(this.daemon, goalId, device);
    }
    // not a link problem: nothing is ever going to attach this goal
    throw new RaoError(
      ErrorCode.GoalNotFound,
      `transport cannot re-attach goals on ${device.id}`,
    );
  }

  async steer(
    device: DeviceRecord,
    goalId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    // a goal this process never opened (recovered after a restart) ran on
    // the daemon: spawn sessions do not survive their process
    return this.mode.get(goalId) === "spawn"
      ? false
      : (this.daemon.steer?.(device, goalId, payload) ?? false);
  }

  async goalEvents(device: DeviceRecord, goalId: string): Promise<RaoEvent[] | null> {
    return this.mode.get(goalId) === "spawn"
      ? null
      : (this.daemon.goalEvents?.(device, goalId) ?? null);
  }
}

/**
 * The transport for a node's own dispatches.
 *
 *   spawn  — one SSH session per goal, no re-attach
 *   daemon — the on-device daemon hosts goals; survives a lost bridge
 *   auto   — daemon by default, spawn per device for a while when the
 *            daemon cannot be ensured (see AutoSshTransport)
 *
 * `viaLink` rides the node's link to the server for devices reached as
 * registry nodes (transport === "node").
 */
export function buildNodeTransport(
  settings: { transportMode?: "auto" | "daemon" | "spawn"; rdaDir?: string },
  viaLink: RegistryTransport | null,
  hooks: AutoSshOptions = {},
): Transport {
  const rdaDir = settings.rdaDir ?? "$HOME/.rao/runtime";
  let ssh: Transport;
  switch (settings.transportMode ?? "auto") {
    case "spawn":
      ssh = new SshTransport(rdaDir);
      break;
    case "daemon":
      ssh = new SshDaemonTransport(rdaDir);
      break;
    default:
      ssh = new AutoSshTransport(
        new SshDaemonTransport(rdaDir),
        new SshTransport(rdaDir),
        hooks,
      );
  }
  return viaLink ? new MultiTransport(ssh, viaLink) : ssh;
}
