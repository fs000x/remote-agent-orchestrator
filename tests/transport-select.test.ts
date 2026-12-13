/**
 * Transport selection for the SSH transports (v1 "transportMode") — the
 * piece that must behave differently in a long-lived core than it did in a
 * short-lived MCP server: the daemon/spawn decision is made per device and
 * expires, instead of once per process forever.
 */
import { describe, expect, it, vi } from "vitest";
import type { DeviceRecord } from "../src/devices.js";
import type { GoalChannel, Transport } from "../src/orchestrator.js";
import { ErrorCode, RaoError, type DispatchedGoal, type RaoEvent } from "../src/protocol.js";
import { AutoSshTransport, buildNodeTransport, type SshLike } from "../src/transports/select.js";

const device: DeviceRecord = { id: "box", host: "10.0.0.5", user: "u" };
const goal = { goalId: "g", deviceId: "box", objective: "x" } as unknown as DispatchedGoal;
const chan = (name: string): GoalChannel => ({
  goalId: "g", events: [], event_seqs: [], stderr_text: [], exit_code: null, killed: false,
  closed: false, supports_resume: name === "daemon",
  waitEvent: async () => [null, 0], writeLine: () => true, alive: () => true,
  kill: () => {}, close: () => {}, waitExit: async () => 0,
});

/** an SSH transport that counts calls and can be told to fail provisioning */
function fakeSsh(name: "daemon" | "spawn"): SshLike & { calls: string[]; failProvision: boolean } {
  const self = {
    name,
    calls: [] as string[],
    failProvision: false,
    async provision(): Promise<unknown> {
      self.calls.push("provision");
      if (self.failProvision) throw new Error("daemon failed to start");
      return { restarted: false };
    },
    async openSession(): Promise<GoalChannel> {
      self.calls.push("open");
      return chan(name);
    },
    async openResumeSession(): Promise<GoalChannel> {
      self.calls.push("attach");
      return chan("daemon");
    },
    async steer(): Promise<boolean> {
      self.calls.push("steer");
      return true;
    },
    async goalEvents(): Promise<RaoEvent[] | null> {
      self.calls.push("goalEvents");
      return [];
    },
  };
  return self;
}

describe("AutoSshTransport: daemon by default, spawn per device for a while", () => {
  it("uses the daemon when it can be ensured", async () => {
    const daemon = fakeSsh("daemon");
    const spawn = fakeSsh("spawn");
    const t = new AutoSshTransport(daemon, spawn);
    await t.provision(device);
    await t.openSession("g", device, goal);
    expect(t.canResume(device)).toBe(true);
    await t.steer(device, "g", { type: "cancel" });
    await t.goalEvents(device, "g");
    expect(daemon.calls).toEqual(["provision", "open", "steer", "goalEvents"]);
    expect(spawn.calls).toEqual([]);
  });

  it("a device whose daemon cannot be ensured runs over spawn — without failing the goal", async () => {
    const daemon = fakeSsh("daemon");
    const spawn = fakeSsh("spawn");
    daemon.failProvision = true;
    const warn = vi.fn();
    const t = new AutoSshTransport(daemon, spawn, { warn });
    // what a real laptop wake-up looks like: reachable, daemon not up yet
    expect(await t.provision(device)).toMatchObject({ mode: "spawn" });
    await t.openSession("g", device, goal);
    expect(spawn.calls).toEqual(["open"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/daemon unavailable on box.*daemon failed to start/));
    // spawn sessions cannot be re-attached, and their goals are not the daemon's
    expect(t.canResume(device)).toBe(false);
    expect(await t.steer(device, "g", { type: "cancel" })).toBe(false);
    expect(await t.goalEvents(device, "g")).toBeNull();
    expect(daemon.calls).toEqual(["provision"]);
  });

  it("the fallback is for a broken daemon, not for an unreachable device", async () => {
    const daemon = fakeSsh("daemon");
    const spawn = fakeSsh("spawn");
    const offline = new RaoError(ErrorCode.HostOffline, "provision failed: ECONNREFUSED", true, { unreachable: true });
    daemon.provision = async () => { throw offline; };
    const t = new AutoSshTransport(daemon, spawn);
    // spawn would fail the same way: fail fast, and keep the device attachable
    await expect(t.provision(device)).rejects.toBe(offline);
    expect(t.canResume(device)).toBe(true);
    expect(spawn.calls).toEqual([]);
  });

  it("the fallback is scoped to one device and expires: the daemon is tried again", async () => {
    let now = 1_000_000;
    const daemon = fakeSsh("daemon");
    const spawn = fakeSsh("spawn");
    daemon.failProvision = true;
    const t = new AutoSshTransport(daemon, spawn, { now: () => now, probeTtlMs: 60_000 });
    await t.provision(device);
    // another device is not affected by this one's failure
    const other: DeviceRecord = { id: "other", host: "10.0.0.6" };
    daemon.failProvision = false;
    await t.provision(other);
    expect(t.canResume(other)).toBe(true);
    expect(t.canResume(device)).toBe(false);
    daemon.calls.length = 0;
    // still inside the TTL: no second probe of the failing device
    await t.provision(device);
    expect(daemon.calls).toEqual([]);
    // the TTL is over: the daemon is probed again and, being up, used again
    now += 60_001;
    await t.provision(device);
    expect(daemon.calls).toEqual(["provision"]);
    expect(t.canResume(device)).toBe(true);
  });

  it("a goal this process never opened (recovered after a restart) is the daemon's", async () => {
    const daemon = fakeSsh("daemon");
    const spawn = fakeSsh("spawn");
    const t = new AutoSshTransport(daemon, spawn);
    expect(await t.steer(device, "old-goal", { type: "steer", message: "x" })).toBe(true);
    expect(await t.openResumeSession("old-goal", device)).toBeDefined();
    expect(daemon.calls).toEqual(["steer", "attach"]);
  });
});

describe("buildNodeTransport", () => {
  it("spawn mode has no re-attach; daemon mode has; auto is the adaptive one", async () => {
    const spawn = buildNodeTransport({ transportMode: "spawn" }, null);
    const daemon = buildNodeTransport({ transportMode: "daemon" }, null);
    const auto = buildNodeTransport({}, null);
    expect(spawn.canResume?.(device)).toBe(false);
    expect(daemon.canResume?.(device)).toBeUndefined(); // nothing says it cannot
    expect(auto).toBeInstanceOf(AutoSshTransport);
    expect(auto.canResume?.(device)).toBe(true);
    expect(daemon.openResumeSession).toBeTypeOf("function");
  });

  it("registry nodes ride the link; a device that can never be re-attached is reported at once", async () => {
    const link: Transport = {
      openSession: async () => chan("daemon"),
      openResumeSession: async () => {
        throw new RaoError(ErrorCode.NodeOffline, "executor offline", true);
      },
    };
    const t = buildNodeTransport({ transportMode: "spawn" }, link as never);
    const node: DeviceRecord = { id: "n", transport: "node" };
    expect(t.canResume?.(device)).toBe(false);
    expect(t.canResume?.(node)).toBe(true);
    // not a link problem: GoalNotFound, which recovery does not retry
    await expect(t.openResumeSession?.("g", device)).rejects.toMatchObject({ code: ErrorCode.GoalNotFound });
    // a real link problem keeps its code and is retried
    await expect(t.openResumeSession?.("g", node)).rejects.toMatchObject({ code: ErrorCode.NodeOffline });
  });
});
