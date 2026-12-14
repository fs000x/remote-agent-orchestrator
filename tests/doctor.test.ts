/**
 * `rao doctor` checks (DESIGN-V2 §13.7): config, permissions, v1 leftovers,
 * core/link/version, env snapshot, and the platform-specific checks, with
 * injected platform/exec/findCore so every branch runs on any host.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../src/core/config.js";
import { runDoctorReport, type DoctorCheck } from "../src/core/doctor.js";
import { statePaths } from "../src/core/paths.js";
import { RAO_VERSION } from "../src/version.js";

let root: string;
let paths: ReturnType<typeof statePaths>;

const write = (p: string, data: unknown): void => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data, null, 2));
};
const creds = () => ({ apiToken: "a".repeat(43), mcpToken: "m".repeat(43) });
const coreOk = (over: Record<string, unknown> = {}) => ({
  local: 9730, mcp: 9731, instanceId: "i", version: RAO_VERSION, pid: 42, draining: false,
  link: { state: "live", lastError: "", connects: 1, conflict: false, revoked: false },
  ...over,
});
const find = (c: unknown) => (c ? async () => c : async () => null) as never;
const byName = (checks: DoctorCheck[], name: string): DoctorCheck | undefined =>
  checks.find((c) => c.name === name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-doctor-"));
  paths = statePaths(root);
  write(paths.config, defaultConfig());
  write(paths.credentials, creds());
  // POSIX credential files are 0600; the healthy baseline must pass the real
  // permission check on Linux/macOS too (Windows has no mode bits).
  if (process.platform !== "win32") chmodSync(paths.credentials, 0o600);
  write(paths.env, { v: 1, capturedMs: Date.now(), PATH: process.env.PATH ?? "" });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const exec = vi.fn(async (cmd: string, args: string[]) => {
  if (cmd === "loginctl") return { code: 0, out: "Linger=yes\n", err: "" };
  if (cmd === "netsh") return { code: 0, out: "", err: "" };
  if (cmd === "icacls") return { code: 0, out: "", err: "" };
  return { code: 0, out: "", err: "" };
});

describe("doctor: common checks", () => {
  it("a healthy node reports ok for config, credentials, core, handshake, link and env", async () => {
    const r = await runDoctorReport({
      platform: "linux", root, home: "/home/alice", cwd: root,
      findCore: find(coreOk()), exec,
    });
    expect(r.failed).toBe(0);
    expect(byName(r.checks, "config")?.level).toBe("ok");
    expect(byName(r.checks, "core")?.level).toBe("ok");
    expect(byName(r.checks, "version handshake")?.level).toBe("ok");
    expect(byName(r.checks, "env snapshot")?.level).toBe("ok");
    expect(byName(r.checks, "v1 state")?.level).toBe("ok");
  });

  it("a malformed config file fails with the FileError message (file, line, key path)", async () => {
    write(paths.config, { node: { roles: ["root"] } });
    const r = await runDoctorReport({ platform: "linux", root, cwd: root, findCore: find(coreOk()), exec });
    const c = byName(r.checks, "config")!;
    expect(c.level).toBe("fail");
    expect(c.detail).toMatch(/config\.json: invalid config — node\.roles/);
    expect(r.failed).toBeGreaterThan(0);
    write(paths.config, '{\n  "node": {},\n}');
    const r2 = await runDoctorReport({ platform: "linux", root, cwd: root, findCore: find(coreOk()), exec });
    expect(byName(r2.checks, "config")?.detail).toMatch(/invalid JSON \(line 3, column 1\)/);
  });

  it("core not running is a failure with a hint; on Linux the unit and linger are reported", async () => {
    const off = await runDoctorReport({
      platform: "linux", root, home: "/home/alice", cwd: root, findCore: find(null), exec,
    });
    expect(byName(off.checks, "core")).toMatchObject({ level: "fail" });
    expect(byName(off.checks, "core")?.hint).toMatch(/rao start/);
    expect(byName(off.checks, "systemd unit")?.level).toBe("warn");
    expect(byName(off.checks, "linger")?.level).toBe("ok");

    const execOff = vi.fn(async () => ({ code: 0, out: "Linger=no\n", err: "" }));
    const r = await runDoctorReport({
      platform: "linux", root, home: "/home/alice", cwd: root, findCore: find(null), exec: execOff,
    });
    expect(byName(r.checks, "linger")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "linger")?.hint).toMatch(/enable-linger/);
  });

  it("detects a stale env snapshot, version mismatch and a link that is down", async () => {
    write(paths.env, { v: 1, capturedMs: 1, PATH: "/old/bin" });
    const r = await runDoctorReport({
      platform: "linux", root, cwd: root, exec,
      findCore: find(coreOk({
        version: "9.9.9", link: { state: "offline", lastError: "ECONNREFUSED" },
      })),
    });
    expect(byName(r.checks, "version handshake")).toMatchObject({ level: "fail" });
    expect(byName(r.checks, "version handshake")?.hint).toMatch(/rao restart/);
    expect(byName(r.checks, "env snapshot")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "env snapshot")?.hint).toMatch(/rao env refresh/);
    // link state only matters once a server url is configured
    expect(byName(r.checks, "link")?.level).toBe("ok");
    write(paths.config, { ...defaultConfig(), server: { url: "10.0.0.5:9700" } });
    const r2 = await runDoctorReport({
      platform: "linux", root, cwd: root, exec,
      findCore: find(coreOk({ link: { state: "offline", lastError: "ECONNREFUSED" } })),
    });
    expect(byName(r2.checks, "link")).toMatchObject({ level: "warn" });
    expect(byName(r2.checks, "link")?.detail).toMatch(/ECONNREFUSED/);
  });

  it("warns about v1 leftovers and a leftover config/devices.json", async () => {
    write(join(root, "node-key.json"), {});
    write(join(root, "master-token"), "tok");
    write(join(root, "config", "devices.json"), { devices: [] });
    const r = await runDoctorReport({ platform: "linux", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(r.checks, "v1 state")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "v1 state")?.detail).toMatch(/node-key\.json, master-token/);
    expect(byName(r.checks, "v1 state")?.hint).toMatch(/rao migrate/);
    expect(byName(r.checks, "devices.json")).toMatchObject({ level: "warn" });
  });

  it("an execute node with an empty workspace allow-list is warned (all goals rejected)", async () => {
    write(paths.config, { ...defaultConfig(), node: { name: "exec", roles: ["execute"] } });
    const r = await runDoctorReport({ platform: "linux", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(r.checks, "executor policy")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "executor policy")?.detail).toMatch(/WORKSPACE_DENIED/);
  });

  it("credentials with group/other bits fail on POSIX", async () => {
    if (process.platform === "win32") return;
    chmodSync(paths.credentials, 0o644);
    const r = await runDoctorReport({ platform: "linux", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(r.checks, "credentials permissions")).toMatchObject({ level: "fail" });
    chmodSync(paths.credentials, 0o600);
    const ok = await runDoctorReport({ platform: "linux", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(ok.checks, "credentials permissions")?.level).toBe("ok");
  });
});

describe("doctor: platform checks", () => {
  it("macOS: protected directory in the allow-list and Local Network Privacy signatures are warnings", async () => {
    write(paths.config, {
      ...defaultConfig(),
      server: { url: "10.0.0.5:9700" },
      executor: { ...defaultConfig().executor, workspace: { allow: ["/Users/a/Documents/proj"], default: "/Users/a/Documents/proj" } },
    });
    const r = await runDoctorReport({
      platform: "darwin", root, home: "/Users/a", cwd: root, exec,
      findCore: find(coreOk({ link: { state: "offline", lastError: "connect EHOSTUNREACH 10.0.0.5:9700" } })),
    });
    expect(byName(r.checks, "protected directory")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "protected directory")?.detail).toMatch(/Documents/);
    expect(byName(r.checks, "local network privacy")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "local network privacy")?.hint).toMatch(/LaunchDaemon|TN3179/);
  });

  it("Windows: proxy without loopback bypass and an excluded port range are warnings", async () => {
    const winExec = vi.fn(async (cmd: string) => {
      if (cmd === "netsh") {
        return { code: 0, out: "Start Port    End Port\n----------    --------\n  9725        9745\n", err: "" };
      }
      return { code: 0, out: "", err: "" };
    });
    const prev = { ...process.env };
    process.env.HTTP_PROXY = "http://proxy.corp:8080";
    delete process.env.NO_PROXY;
    try {
      const r = await runDoctorReport({
        platform: "win32", root, cwd: root, exec: winExec, findCore: find(coreOk()),
      });
      expect(byName(r.checks, "proxy")).toMatchObject({ level: "warn" });
      expect(byName(r.checks, "proxy")?.hint).toMatch(/127\.0\.0\.1/);
      expect(byName(r.checks, "excluded port range")).toMatchObject({ level: "warn" });
      expect(byName(r.checks, "excluded port range")?.detail).toMatch(/97(30|31)/);
    } finally {
      process.env = prev;
    }
  });

  it("Windows: a scheduled task XML with the wrong settings is flagged; the good XML passes", async () => {
    const dir = join(root, "service");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "rao-core.xml");
    write(file, "<Task><Settings><ExecutionTimeLimit>PT72H</ExecutionTimeLimit><DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries></Settings></Task>");
    const r = await runDoctorReport({ platform: "win32", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(r.checks, "scheduled task")).toMatchObject({ level: "warn" });
    expect(byName(r.checks, "scheduled task")?.detail).toMatch(/ExecutionTimeLimit/);
    write(file, "<Task><Settings><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries></Settings></Task>");
    const r2 = await runDoctorReport({ platform: "win32", root, cwd: root, exec, findCore: find(coreOk()) });
    expect(byName(r2.checks, "scheduled task")?.level).toBe("ok");
  });
});
