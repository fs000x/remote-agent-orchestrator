/**
 * Installer artifacts (DESIGN-V2 §13): snapshot tests for the generated
 * systemd units, launchd plist and Task Scheduler XML, plus dry-run
 * install/uninstall through an injected exec (no machine is touched).
 */
import { describe, expect, it, vi } from "vitest";
import {
  defaultServerConfigPath, defaultServerDataDir, installService, launchdPlist,
  resolveServiceUser, serviceControl, systemdServerUnit, systemdUserUnit, uninstallService,
  windowsTaskXml,
} from "../src/service/installers.js";
import { aclTooOpen, mentionsProtectedDir, proxyBypassesLoopback } from "../src/core/doctor.js";

const base = {
  nodeBin: "/usr/bin/node",
  cliPath: "/usr/lib/node_modules/rao/dist/cli.js",
  stateDir: "/home/alice/.rao",
  dataDir: "/var/lib/rao",
  serverConfig: "/etc/rao/server.json",
};

describe("systemd units", () => {
  it("user unit runs the core as the user and restarts on failure (exit 75 self-heal)", () => {
    const unit = systemdUserUnit(base);
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/rao/dist/cli.js core --quiet --home /home/alice/.rao");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("RestartSec=5");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("User=");
  });

  it("server unit is a hardened system unit with the dedicated user and ReadWritePaths", () => {
    const unit = systemdServerUnit({ ...base, user: "rao" });
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/rao/dist/cli.js server --config /etc/rao/server.json --home /var/lib/rao");
    expect(unit).toContain("User=rao");
    expect(unit).toContain("Group=rao");
    expect(unit).toContain("NoNewPrivileges=yes");
    expect(unit).toContain("ProtectSystem=strict");
    expect(unit).toContain("ProtectHome=yes");
    expect(unit).toContain("RestrictAddressFamilies=AF_INET AF_INET6");
    expect(unit).toContain("ReadWritePaths=/var/lib/rao");
    expect(unit).toContain("WantedBy=multi-user.target");
  });
});

describe("launchd plist", () => {
  it("LaunchDaemon form carries Label, absolute ProgramArguments, UserName, RunAtLoad, KeepAlive", () => {
    const plist = launchdPlist({ ...base, role: "node", label: "com.rao.core", userName: "alice" });
    expect(plist).toContain("<key>Label</key><string>com.rao.core</string>");
    expect(plist).toContain("<string>/usr/bin/node</string>");
    expect(plist).toContain("<string>core</string>");
    expect(plist).toContain("<string>--home</string>");
    expect(plist).toContain("<string>/home/alice/.rao</string>");
    expect(plist).toContain("<key>UserName</key><string>alice</string>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(plist).toContain("<key>StandardOutPath</key><string>/home/alice/.rao/core.log</string>");
  });

  it("LaunchAgent form omits UserName and is labelled com.rao.core", () => {
    const plist = launchdPlist({ ...base, role: "node", label: "com.rao.core", userName: null });
    expect(plist).not.toContain("UserName");
    expect(plist).toContain("com.rao.core");
  });

  it("server plist runs the server subcommand with --config and --home", () => {
    const plist = launchdPlist({ ...base, role: "server", label: "com.rao.server", userName: "rao" });
    expect(plist).toContain("<string>com.rao.server</string>");
    expect(plist).toContain("<string>server</string>");
    expect(plist).toContain("<string>--config</string>");
    expect(plist).toContain("<string>/etc/rao/server.json</string>");
    expect(plist).toContain("<string>/var/lib/rao</string>");
    expect(plist).toContain("<key>UserName</key><string>rao</string>");
  });
});

describe("Windows Task Scheduler XML", () => {
  it("node task: logon trigger, current user InteractiveToken, no console window via conhost --headless", () => {
    const xml = windowsTaskXml({
      ...base, role: "node", at: "logon", account: "PC\\alice",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe", cliPath: "C:\\rao\\dist\\cli.js", stateDir: "C:\\Users\\alice\\.rao",
      taskName: "rao-core",
    });
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<UserId>PC\\alice</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<Command>conhost.exe</Command>");
    expect(xml).toContain(`--headless "C:\\Program Files\\nodejs\\node.exe" C:\\rao\\dist\\cli.js core --quiet --home C:\\Users\\alice\\.rao`);
    // the settings the Task Scheduler defaults get wrong (§13.4)
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(xml).toContain("<StartWhenAvailable>true</StartWhenAvailable>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<RestartOnFailure>");
    expect(xml).toContain("<Interval>PT1M</Interval>");
    expect(xml).toContain("<Count>3</Count>");
  });

  it("server task: boot trigger, SYSTEM principal with highest privileges, --config/--home", () => {
    const xml = windowsTaskXml({
      ...base, role: "server", at: "startup",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe", cliPath: "C:\\rao\\dist\\cli.js",
      dataDir: "C:\\ProgramData\\rao", serverConfig: "C:\\ProgramData\\rao\\server.json",
      stateDir: "C:\\ProgramData\\rao", taskName: "rao-server",
    });
    expect(xml).toContain("<BootTrigger>");
    expect(xml).toContain("<UserId>S-1-5-18</UserId>");
    expect(xml).toContain("<RunLevel>HighestAvailable</RunLevel>");
    expect(xml).toContain("server --config C:\\ProgramData\\rao\\server.json --home C:\\ProgramData\\rao");
    const svcUser = windowsTaskXml({
      ...base, role: "server", at: "startup", account: "PC\\rao",
      dataDir: "C:\\ProgramData\\rao", serverConfig: "C:\\ProgramData\\rao\\server.json",
      taskName: "rao-server",
    });
    expect(svcUser).toContain("<LogonType>S4U</LogonType>");
    expect(svcUser).not.toContain("<Password>");
  });
});

describe("install / uninstall (dry run + injected exec)", () => {
  it("linux node install writes the user unit and runs systemctl --user", async () => {
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return { code: 0, out: "", err: "" };
    });
    const r = await installService({
      role: "node", platform: "linux", nodeBin: "/usr/bin/node", cliPath: "/rao/dist/cli.js",
      stateDir: "/home/alice/.rao", home: "/home/alice", exec, dryRun: true,
    });
    expect(r.ok).toBe(true);
    expect(r.artifacts[0]!.path).toBe("/home/alice/.config/systemd/user/rao-core.service");
    expect(r.artifacts[0]!.content).toContain("core --quiet --home /home/alice/.rao");
    expect(r.actions).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now rao-core.service",
    ]);
    expect(r.notes.join("\n")).toMatch(/loginctl enable-linger/);
    expect(exec).not.toHaveBeenCalled(); // dry run never runs the manager
    void calls;
  });

  it("windows node install creates the task XML and registers + runs it; uninstall ends and deletes it", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "rao-winsvc-"));
    const stateDir = join(home, ".rao");
    try {
      const calls: string[] = [];
      const exec = vi.fn(async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        return { code: 0, out: "", err: "" };
      });
      const r = await installService({
        role: "node", platform: "win32", stateDir,
        nodeBin: "C:\\node\\node.exe", cliPath: "C:\\rao\\dist\\cli.js", exec, taskName: "rao-core-test",
        home,
      });
      expect(r.ok).toBe(true);
      // dryRun defaults false here: the XML is written under stateDir/service
      expect(r.artifacts[0]!.path).toBe(join(stateDir, "service", "rao-core-test.xml"));
      expect(calls[0]).toMatch(/^schtasks \/Create \/TN rao-core-test \/XML /);
      expect(calls[1]).toBe("schtasks /Run /TN rao-core-test");
      const u = await uninstallService({
        role: "node", platform: "win32", stateDir, exec, taskName: "rao-core-test",
      });
      expect(u.ok).toBe(true);
      expect(u.actions).toEqual([
        "schtasks /End /TN rao-core-test",
        "schtasks /Delete /TN rao-core-test /F",
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("server install (dry run) produces the unit and the enable steps", async () => {
    const r = await installService({
      role: "server", platform: "linux", nodeBin: "/usr/bin/node", cliPath: "/rao/dist/cli.js",
      stateDir: "/home/alice/.rao", dataDir: "/var/lib/rao", serverConfig: "/etc/rao/server.json",
      user: "rao", dryRun: true, home: "/home/alice",
    });
    expect(r.ok).toBe(true);
    expect(r.artifacts[0]!.path).toBe("/etc/systemd/system/rao-server.service");
    expect(r.artifacts[0]!.content).toContain("User=rao");
    expect(r.actions).toContain("systemctl daemon-reload");
    expect(r.actions).toContain("systemctl enable --now rao-server.service");
    expect(r.actions).toContain("chown -R rao /var/lib/rao");
    expect(r.actions).toContain("chmod 0644 /etc/rao/server.json");
  });

  it("a failed service manager call is reported, not thrown", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "rao-svc-"));
    try {
      const exec = vi.fn(async () => ({ code: 1, out: "", err: "no systemd user session" }));
      const r = await installService({
        role: "node", platform: "linux", stateDir: join(home, ".rao"), home,
        exec, dryRun: true,
      });
      expect(r.ok).toBe(true); // dry run skips the manager
      const r2 = await installService({
        role: "node", platform: "linux", stateDir: join(home, ".rao"), home,
        exec, dryRun: false,
      });
      expect(r2.ok).toBe(false);
      expect(r2.error).toMatch(/systemctl.*failed/);
      expect(r2.notes.join("\n")).toMatch(/enable-linger/);
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it("serviceControl maps actions to the platform manager (dry run)", async () => {
    expect((await serviceControl("node", "start", { platform: "linux", dryRun: true })).ok).toBe(true);
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return { code: 0, out: "active\n", err: "" };
    });
    const r = await serviceControl("node", "status", { platform: "linux", exec });
    expect(calls).toEqual(["systemctl --user is-active rao-core.service"]);
    expect(r.ok).toBe(true);
    await serviceControl("server", "restart", { platform: "win32", exec });
    expect(calls.slice(-2)).toEqual(["schtasks /End /TN rao-server", "schtasks /Run /TN rao-server"]);
  });
});

describe("node service user resolution (sudo keeps only SUDO_USER)", () => {
  it("uses SUDO_USER under sudo instead of USER=root", () => {
    expect(resolveServiceUser({ USER: "root", LOGNAME: "root", SUDO_USER: "alice" }, { isRoot: true }))
      .toEqual({ user: "alice" });
    expect(resolveServiceUser({ USER: "root", SUDO_USER: "alice" }, { platform: "darwin", isRoot: true }))
      .toEqual({ user: "alice" });
  });
  it("refuses root without SUDO_USER and explicit --account root on POSIX", () => {
    const darwin = resolveServiceUser({ USER: "root", LOGNAME: "root" }, { platform: "darwin", isRoot: true });
    expect(darwin.user).toBe("");
    expect(darwin.error).toMatch(/--account/);
    const linux = resolveServiceUser({ USER: "root" }, { platform: "linux", isRoot: true });
    expect(linux.user).toBe("");
    expect(linux.error).toMatch(/not root/);
    const explicitRoot = resolveServiceUser({}, { platform: "linux", isRoot: true, account: "root" });
    expect(explicitRoot.user).toBe("");
    expect(explicitRoot.error).toMatch(/must not run as root/);
  });
  it("non-root uses the invoking user; --account wins anywhere", () => {
    expect(resolveServiceUser({ USER: "alice" }, { platform: "linux", isRoot: false })).toEqual({ user: "alice" });
    expect(resolveServiceUser({ USER: "root", SUDO_USER: "alice" }, { isRoot: true, account: "bob" }))
      .toEqual({ user: "bob" });
    expect(resolveServiceUser({}, { platform: "win32", isRoot: false, account: "SYSTEM" }))
      .toEqual({ user: "SYSTEM" });
  });
});

describe("node install ownership and write failures", () => {
  it("macOS root node install (LaunchDaemon) chowns the state dir back to the login user before bootstrap", async () => {
    const exec = vi.fn(async () => ({ code: 0, out: "", err: "" }));
    const r = await installService({
      role: "node", platform: "darwin", nodeBin: "/usr/bin/node", cliPath: "/rao/dist/cli.js",
      stateDir: "/Users/alice/.rao", home: "/Users/alice", user: "alice", isRoot: true,
      exec, dryRun: true,
    });
    expect(r.ok).toBe(true);
    expect(r.artifacts[0]!.path).toBe("/Library/LaunchDaemons/com.rao.core.plist");
    expect(r.artifacts[0]!.content).toContain("<key>UserName</key><string>alice</string>");
    const chown = r.actions.findIndex((c) => c.startsWith("chown -R alice /Users/alice/.rao"));
    const boot = r.actions.findIndex((c) => c.startsWith("launchctl bootstrap system"));
    expect(chown).toBeGreaterThanOrEqual(0);
    expect(boot).toBeGreaterThan(chown);
    expect(exec).not.toHaveBeenCalled();
  });

  it("macOS reinstall boots the existing launchd job out before bootstrap (bootstrap fails with EIO otherwise)", async () => {
    const exec = vi.fn(async () => ({ code: 0, out: "", err: "" }));
    const r = await installService({
      role: "node", platform: "darwin", nodeBin: "/usr/bin/node", cliPath: "/rao/dist/cli.js",
      stateDir: "/Users/alice/.rao", home: "/Users/alice", user: "alice", isRoot: true,
      exec, dryRun: true,
    });
    expect(r.ok).toBe(true);
    const bootout = r.actions.findIndex((c) => c.startsWith("launchctl bootout system/com.rao.core"));
    const bootstrap = r.actions.findIndex((c) => c.startsWith("launchctl bootstrap system"));
    expect(bootout).toBeGreaterThanOrEqual(0);
    expect(bootstrap).toBeGreaterThan(bootout);
    expect(exec).not.toHaveBeenCalled();
  });

  it("an unwritable artifact path is reported as ok:false, not thrown, and skips the manager", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const tmp = mkdtempSync(join(tmpdir(), "rao-svcfail-"));
    const notADir = join(tmp, "file");
    writeFileSync(notADir, "x");
    try {
      const exec = vi.fn(async () => ({ code: 0, out: "", err: "" }));
      const r = await installService({
        role: "node", platform: "darwin", nodeBin: "/usr/bin/node", cliPath: "/rao/dist/cli.js",
        stateDir: "/x/.rao", home: notADir, user: "alice", exec, dryRun: false,
      });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/cannot write/);
      expect(exec).not.toHaveBeenCalled();
    } finally {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe("macOS launchd service control domains", () => {
  it("status/restart discover a system-domain LaunchDaemon instead of only trying gui/<uid>", async () => {
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "print" && args[1]!.startsWith("gui/")) {
        return { code: 113, out: "", err: "Could not find service \"com.rao.core\" in domain for user gui: 501" };
      }
      if (args[0] === "print" && args[1] === "system/com.rao.core") {
        return { code: 0, out: "state = running\n", err: "" };
      }
      return { code: 0, out: "", err: "" };
    });
    const status = await serviceControl("node", "status", { platform: "darwin", exec, uid: 501, isRoot: true });
    expect(status.ok).toBe(true);
    expect(calls).toContain("launchctl print system/com.rao.core");

    calls.length = 0;
    const restarted = await serviceControl("node", "restart", { platform: "darwin", exec, uid: 501, isRoot: true });
    expect(restarted.ok).toBe(true);
    expect(calls).toContain("launchctl kickstart -k system/com.rao.core");

    calls.length = 0;
    const nonRoot = await serviceControl("node", "start", { platform: "darwin", exec, uid: 501, isRoot: false });
    expect(nonRoot.ok).toBe(false);
    expect(nonRoot.err).toMatch(/sudo rao start/);
  });

  it("a LaunchAgent (gui domain) keeps using gui/<uid>", async () => {
    const calls: string[] = [];
    const exec = vi.fn(async (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "print" && args[1] === "gui/501/com.rao.core") {
        return { code: 0, out: "state = running\n", err: "" };
      }
      if (args[0] === "kickstart" && args[args.length - 1] === "gui/501/com.rao.core") {
        return { code: 0, out: "", err: "" };
      }
      return { code: 113, out: "", err: "Could not find service" };
    });
    const r = await serviceControl("node", "restart", { platform: "darwin", exec, uid: 501, isRoot: false });
    expect(r.ok).toBe(true);
    expect(calls).toContain("launchctl kickstart -k gui/501/com.rao.core");
  });
});

describe("platform defaults and pure helpers", () => {
  it("server paths per platform", () => {
    expect(defaultServerConfigPath("linux")).toBe("/etc/rao/server.json");
    expect(defaultServerDataDir("linux")).toBe("/var/lib/rao");
    expect(defaultServerConfigPath("win32")).toMatch(/ProgramData/);
    expect(defaultServerDataDir("win32")).toMatch(/ProgramData.rao$/i);
  });

  it("macOS protected directories are detected in a workspace allow-list", () => {
    expect(mentionsProtectedDir(["/Users/a/work", "/Users/a/Documents/proj"], "/Users/a")).toBe("/Users/a/Documents/proj");
    expect(mentionsProtectedDir(["/Users/a/Desktop"], "/Users/a")).toBe("/Users/a/Desktop");
    expect(mentionsProtectedDir(["/Users/a/work"], "/Users/a")).toBeNull();
    expect(mentionsProtectedDir(["/Users/a/Downloads2"], "/Users/a")).toBeNull();
  });

  it("Windows proxy bypass check", () => {
    expect(proxyBypassesLoopback({})).toEqual({ proxy: false, bypass: true });
    expect(proxyBypassesLoopback({ HTTP_PROXY: "http://p:8080" })).toEqual({ proxy: true, bypass: false });
    expect(proxyBypassesLoopback({ HTTP_PROXY: "http://p:8080", NO_PROXY: "localhost,127.0.0.1" }).bypass).toBe(true);
    expect(proxyBypassesLoopback({ HTTPS_PROXY: "http://p:8080" }, "10.0.0.0/8;<local>").bypass).toBe(true);
  });

  it("icacls output with broad Users/Everyone write grants is flagged", () => {
    expect(aclTooOpen("C:\\ProgramData\\rao BUILTIN\\Administrators:(OI)(CI)(F)\n                     NT AUTHORITY\\SYSTEM:(OI)(CI)(F)")).toBe(false);
    expect(aclTooOpen("C:\\ProgramData\\rao NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n                     BUILTIN\\Users:(OI)(CI)(RX)")).toBe(true);
    expect(aclTooOpen("                    Everyone:(F)")).toBe(true);
  });
});
