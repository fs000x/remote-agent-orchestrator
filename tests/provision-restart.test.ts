/**
 * Conditional daemon restart in SshDaemonTransport.provision().
 *
 * Regression: v0.10–v1.1.6 ran `pkill -f 'rda_daemon.mjs serve'` on EVERY
 * dispatch. The daemon hosts running goals, so dispatching goal #2 to a
 * device killed goal #1. The single-instance guarantee (v0.10 field bug)
 * must still hold: >1 serve process, stale code or a dead daemon → restart.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sshCalls: string[] = [];
let probeReply = "";
let staleFiles: string[] = [];

vi.mock("../src/transports/ssh2util.js", async (orig) => {
  const real = await orig<typeof import("../src/transports/ssh2util.js")>();
  return {
    ...real,
    sshExec: vi.fn(async (_dev: unknown, cmd: string) => {
      sshCalls.push(cmd);
      if (cmd.includes("rda_daemon.mjs probe")) {
        return { code: 0, stdout: probeReply, stderr: "" };
      }
      if (cmd.includes("pgrep")) return { code: 0, stdout: "serve_count=0\n", stderr: "" };
      // ping after start → alive
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
});
vi.mock("../src/provision.js", async (orig) => {
  const real = await orig<typeof import("../src/provision.js")>();
  return {
    ...real,
    ensureRda: vi.fn(async () => ({
      deployed: staleFiles.length > 0, checked: true, stale: staleFiles,
    })),
  };
});

const { SshDaemonTransport, parseProbe, restartReason } =
  await import("../src/transports/sshDaemon.js");
const { localHashes } = await import("../src/provision.js");

const LOCAL = localHashes().__combined__!;
const device = { id: "d1", host: "h", user: "u", transport: "ssh" } as any;
const probeLine = (o: Record<string, unknown>) =>
  JSON.stringify({ type: "probe", diskCodeHash: LOCAL, ...o }) + "\n";

beforeEach(() => {
  sshCalls.length = 0;
  staleFiles = [];
});

describe("restartReason", () => {
  const healthy = { alive: true, codeHash: LOCAL, serveCount: 1 };
  it("healthy, current, single daemon → keep it", () => {
    expect(restartReason(healthy, LOCAL, [])).toBeNull();
  });
  it("re-deployed files → restart", () => {
    expect(restartReason(healthy, LOCAL, ["rda.mjs"])).toMatch(/rda\.mjs/);
  });
  it("daemon down → restart", () => {
    expect(restartReason({ ...healthy, alive: false }, LOCAL, [])).not.toBeNull();
  });
  it("stale in-memory code → restart", () => {
    expect(restartReason({ ...healthy, codeHash: "x" }, LOCAL, [])).toMatch(/stale/);
  });
  it("multiple instances (v0.10 field bug) → restart", () => {
    expect(restartReason({ ...healthy, serveCount: 2 }, LOCAL, [])).toMatch(/found 2/);
  });
  it("pgrep unavailable does not force a restart", () => {
    expect(restartReason({ ...healthy, serveCount: null }, LOCAL, [])).toBeNull();
  });
});

describe("parseProbe", () => {
  it("reads probe JSON and serve count among noise", () => {
    const p = parseProbe(`motd\n${probeLine({ alive: true, codeHash: "abc" })}serve_count=1\n`);
    expect(p).toEqual({ alive: true, codeHash: "abc", serveCount: 1 });
  });
  it("garbage → treated as down", () => {
    expect(parseProbe("bash: node: not found\n")).toEqual({
      alive: false, codeHash: null, serveCount: null,
    });
  });
});

describe("SshDaemonTransport.provision", () => {
  it("healthy current daemon → no pkill (running goals survive)", async () => {
    probeReply = probeLine({ alive: true, codeHash: LOCAL }) + "serve_count=1\n";
    const r: any = await new SshDaemonTransport("/rd").provision(device);
    expect(r.restarted).toBe(false);
    expect(sshCalls.some((c) => c.includes("pkill"))).toBe(false);
    expect(sshCalls.some((c) => c.includes("rda_daemon.mjs start"))).toBe(false);
  });

  it("two serve processes → kill all, start one", async () => {
    probeReply = probeLine({ alive: true, codeHash: LOCAL }) + "serve_count=2\n";
    const r: any = await new SshDaemonTransport("/rd").provision(device);
    expect(r.restarted).toBe(true);
    const kill = sshCalls.findIndex((c) => c.includes("pkill"));
    const start = sshCalls.findIndex((c) => c.includes("rda_daemon.mjs start"));
    expect(kill).toBeGreaterThanOrEqual(0);
    expect(start).toBeGreaterThan(kill);
    // pattern must not match the remote shell running pkill itself
    expect(sshCalls[kill]).toContain("[r]da_daemon.mjs serve");
  });

  it("concurrent provisions of one device share a single restart", async () => {
    probeReply = probeLine({ alive: false }) + "serve_count=0\n";
    const t = new SshDaemonTransport("/rd");
    await Promise.all([t.provision(device), t.provision(device), t.provision(device)]);
    expect(sshCalls.filter((c) => c.includes("rda_daemon.mjs start")).length).toBe(1);
  });
});

describe("daemon probe (real rda_daemon.mjs)", () => {
  const DAEMON = fileURLToPath(new URL("../src/runtime/rda_daemon.mjs", import.meta.url));
  const run = promisify(execFile);
  let home = "";
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "rao-probe-")); });
  afterEach(async () => {
    await run(process.execPath, [DAEMON, "--home", home, "stop"]).catch(() => {});
    await rm(home, { recursive: true, force: true });
  });

  it("daemon codeHash matches provision's __combined__ (file lists in sync)", async () => {
    const down = parseProbe((await run(process.execPath, [DAEMON, "--home", home, "probe"])).stdout);
    expect(down.alive).toBe(false);
    await run(process.execPath, [DAEMON, "--home", home, "start"]);
    const { stdout } = await run(process.execPath, [DAEMON, "--home", home, "probe"]);
    const raw = JSON.parse(stdout.trim());
    expect(raw.diskCodeHash).toBe(LOCAL);
    expect(parseProbe(stdout)).toMatchObject({ alive: true, codeHash: LOCAL });
  }, 20000);
});
