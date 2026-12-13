/**
 * SSH daemon transport (v0.3+): the on-device daemon is loopback-only; the
 * orchestrator reaches it through `client-bridge` piping the TCP socket over
 * the SSH channel (the bridge auths itself with the local daemon.json token).
 *
 * provision(): upload stale runtime files AND restart the daemon when its
 * code changed (a running daemon keeps old in-memory code). v0.10
 * single-instance guarantee: kill ALL serve processes, then start exactly
 * one — multiple daemons of different versions made goal bridges randomly
 * attach to a stale engine (field bug).
 *
 * The restart is CONDITIONAL. The daemon hosts running goals, so
 * restarting on every dispatch (as v0.10–v1.1.6 did) killed them. Restart
 * only when files were re-deployed, the daemon is down, its in-memory
 * codeHash differs from local, or the serve-process count is not 1 — the
 * last check keeps the single-instance guarantee.
 */
import { ErrorCode, RaoError, type DispatchedGoal } from "../protocol.js";
import { passwordOf, type DeviceRecord } from "../devices.js";
import { connectClient, execOn, sshExec, type ClientChannel } from "./ssh2util.js";
import { DaemonChannelBase } from "./daemonChannel.js";
import { GoalChannelBase } from "./channel.js";
import type { Transport } from "../orchestrator.js";
import { ensureRda, localHashes } from "../provision.js";

const BRIDGE_COMMAND = "cd {rdaDir} && node rda_daemon.mjs client-bridge";

/* `[r]da…` matches the daemon's argv but not the remote shell running
 * pkill/pgrep, whose own command line contains the literal pattern
 * (a bare pattern made pkill kill its parent shell). */
const SERVE_PATTERN = "'[r]da_daemon.mjs serve'";
const SERVE_COUNT =
  `if command -v pgrep >/dev/null 2>&1; then ` +
  `echo "serve_count=$(pgrep -f ${SERVE_PATTERN} | wc -l)"; ` +
  `else echo serve_count=unknown; fi`;

export function probeCommand(rdaDir: string): string {
  return `cd ${rdaDir} && node rda_daemon.mjs probe; ${SERVE_COUNT}`;
}

export interface DaemonProbe {
  alive: boolean;
  codeHash: string | null;
  /** number of `serve` processes; null when pgrep is unavailable */
  serveCount: number | null;
}

export function parseServeCount(stdout: string): number | null {
  const m = /serve_count=\s*(\d+)/.exec(stdout);
  return m ? Number(m[1]) : null;
}

/** parse `probeCommand` output; unparseable output → treated as down */
export function parseProbe(stdout: string): DaemonProbe {
  let alive = false;
  let codeHash: string | null = null;
  for (const line of stdout.split("\n")) {
    try {
      const m = JSON.parse(line.trim());
      if (m && m.type === "probe") {
        alive = m.alive === true;
        codeHash = typeof m.codeHash === "string" ? m.codeHash : null;
      }
    } catch { /* not the probe line */ }
  }
  return { alive, codeHash, serveCount: parseServeCount(stdout) };
}

/** null = keep the running daemon (and its goals); otherwise why to restart */
export function restartReason(
  probe: DaemonProbe,
  localCombined: string,
  stale: readonly string[],
): string | null {
  if (stale.length) return `runtime files updated: ${stale.join(",")}`;
  if (!probe.alive) return "daemon not running";
  if (probe.codeHash !== localCombined) return "daemon runs stale code";
  if (probe.serveCount !== null && probe.serveCount !== 1) {
    return `expected 1 serve process, found ${probe.serveCount}`;
  }
  return null;
}

export class SshDaemonChannel extends DaemonChannelBase {
  private client: import("ssh2").Client | null = null;
  private chan: ClientChannel | null = null;

  constructor(
    goalId: string,
    private readonly device: DeviceRecord,
    private readonly rdaDir: string,
  ) {
    super(goalId, "bridge");
  }

  protected async openLink(): Promise<void> {
    try {
      this.client = await connectClient(this.device);
    } catch (err) {
      throw err instanceof RaoError
        ? err
        : new RaoError(ErrorCode.HostOffline, `ssh bridge: ${String(err)}`, true);
    }
    let stream: ClientChannel;
    try {
      stream = await new Promise<ClientChannel>((resolve, reject) => {
        this.client!.exec(
          BRIDGE_COMMAND.replace("{rdaDir}", this.rdaDir),
          (err, ch) => (err ? reject(err) : resolve(ch)),
        );
      });
    } catch (err) {
      this.close();
      throw new RaoError(ErrorCode.TransportLost, `exec bridge: ${String(err)}`, true);
    }
    this.chan = stream;
    stream.stdout.on("data", (c: Buffer) => this.stream.push(c.toString("utf8")));
    stream.stderr.on("data", (c: Buffer) => {
      for (const ln of c.toString("utf8").split("\n")) {
        if (ln.trim()) this.addStderr(`[bridge] ${ln.trim().slice(0, 200)}`);
      }
    });
    stream.on("close", () => this.stream.end());
    stream.on("error", () => this.stream.end());
  }

  protected sendLine(obj: Record<string, unknown>): void {
    this.chan!.stdin.write(JSON.stringify(obj) + "\n");
  }

  protected linkAlive(): boolean {
    return this.chan !== null && !this.chan.destroyed && this.exit_code === null;
  }

  protected closeLink(): void {
    try { this.chan?.close(); } catch { /* gone */ }
    try { this.client?.end(); } catch { /* gone */ }
    this.stream.end();
  }
}

export class SshDaemonTransport implements Transport {
  constructor(private readonly rdaDir: string) {}

  private devRdaDir(device: DeviceRecord): string {
    return device.rdaDir || this.rdaDir;
  }

  /** in-flight provision per device: concurrent dispatches to one device
   *  share a single check/restart instead of racing pkill against start */
  private readonly provisioning = new Map<string, Promise<unknown>>();

  /** upload stale files; restart the daemon ONLY when it is down, runs
   *  stale code, or more than one instance exists. The daemon hosts
   *  running goals, so an unconditional restart kills them. */
  async provision(device: DeviceRecord): Promise<unknown> {
    const inflight = this.provisioning.get(device.id);
    if (inflight) return inflight;
    const p = this.doProvision(device).finally(() => {
      this.provisioning.delete(device.id);
    });
    this.provisioning.set(device.id, p);
    return p;
  }

  private async doProvision(device: DeviceRecord): Promise<unknown> {
    const rd = this.devRdaDir(device);
    const r = await ensureRda(device, rd);
    if ("error" in r && r.error) {
      // `unreachable` tells AutoSshTransport not to fall back to spawn mode:
      // spawn would fail the same way, and the device must stay attachable
      throw new RaoError(
        ErrorCode.HostOffline, `provision failed: ${r.error}`, true, { unreachable: true },
      );
    }
    const { stdout } = await sshExec(device, probeCommand(rd), 15000);
    const reason = restartReason(
      parseProbe(stdout),
      localHashes().__combined__ ?? "",
      r.stale ?? [],
    );
    if (reason === null) return { ...r, restarted: false };
    await this.restartDaemon(device, rd);
    return { ...r, restarted: true, restartReason: reason };
  }

  /** SINGLE-INSTANCE guarantee (see header): kill ALL serve processes,
   *  wait until none is left, start exactly one, ping-verify. */
  private async restartDaemon(device: DeviceRecord, rd: string): Promise<void> {
    await sshExec(device, `pkill -f ${SERVE_PATTERN} 2>/dev/null; true`, 10000);
    const ping = `cd ${rd} && node rda_daemon.mjs ping`;
    let gone = false;
    for (let i = 0; i < 15; i++) {
      const { stdout } = await sshExec(device, SERVE_COUNT, 10000);
      const n = parseServeCount(stdout);
      if (n === 0) { gone = true; break; }
      if (n === null) {
        // no pgrep: fall back to "the recorded daemon stopped answering"
        const { code } = await sshExec(device, ping, 10000);
        if (code !== 0) { gone = true; break; }
      }
      await new Promise((res) => setTimeout(res, 300));
    }
    if (!gone) {
      // the v0.10 field bug: a daemon that ignores SIGTERM survives the
      // restart and coexists with the new one; escalate
      await sshExec(device, `pkill -9 -f ${SERVE_PATTERN} 2>/dev/null; true`, 10000);
      await new Promise((res) => setTimeout(res, 500));
    }
    await sshExec(device, `cd ${rd} && node rda_daemon.mjs start`, 25000);
    let up = false;
    for (let i = 0; i < 15; i++) {
      const { code } = await sshExec(device, ping, 10000);
      if (code === 0) { up = true; break; }
      await new Promise((res) => setTimeout(res, 300));
    }
    if (!up) {
      throw new RaoError(ErrorCode.HostOffline, "daemon failed to start", true);
    }
  }

  async ensureDaemon(device: DeviceRecord): Promise<boolean> {
    try {
      await this.provision(device);
      return true;
    } catch (err) {
      if (err instanceof RaoError) return false;
      throw err;
    }
  }

  /** v0.9 control-plane steer: one-shot inject over a fresh on-device
   *  connection (bypasses the goal's event bridge entirely). */
  async steer(
    device: DeviceRecord,
    goalId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const rd = this.devRdaDir(device);
    const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
    const cmd = `cd ${rd} && node rda_daemon.mjs inject-one --goal-id ${goalId} --payload-b64 ${b64}`;
    const { code, stdout } = await sshExec(device, cmd, 15000);
    for (const line of stdout.trim().split("\n")) {
      try {
        const m = JSON.parse(line.trim());
        if (m.type === "injected") return m.queued === "delivered";
      } catch { /* skip noise */ }
    }
    void code;
    return false;
  }

  /** authoritative event list from the daemon (mirror reconcile) */
  async goalEvents(device: DeviceRecord, goalId: string): Promise<import("../protocol.js").RaoEvent[] | null> {
    const rd = this.devRdaDir(device);
    const cmd = `cd ${rd} && node rda_daemon.mjs status-one --goal-id ${goalId}`;
    const { stdout } = await sshExec(device, cmd, 15000);
    for (const line of stdout.trim().split("\n")) {
      try {
        const m = JSON.parse(line.trim());
        if (m.type === "goal_snapshot") return m.events ?? [];
      } catch { /* skip noise */ }
    }
    return null;
  }

  async openSession(
    goalId: string,
    device: DeviceRecord,
    goal: DispatchedGoal,
  ): Promise<SshDaemonChannel> {
    const chan = new SshDaemonChannel(goalId, device, this.devRdaDir(device));
    await chan.connectAndStart(goal, false);
    return chan;
  }

  async openResumeSession(
    goalId: string,
    device: DeviceRecord,
  ): Promise<SshDaemonChannel> {
    const chan = new SshDaemonChannel(goalId, device, this.devRdaDir(device));
    await chan.connectAndStart(null, true);
    return chan;
  }
}

/** retained parity export */
export const password_of = passwordOf;
