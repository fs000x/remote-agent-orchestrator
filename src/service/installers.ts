/**
 * Platform service installers (DESIGN-V2 §13): systemd user units on Linux,
 * launchd plist on macOS, Task Scheduler XML on Windows. The generators are
 * pure functions (snapshot-tested without touching the machine); install /
 * uninstall run the platform's own tool (systemctl / launchctl / schtasks).
 *
 *   node   — runs as the logging-in user: `core --quiet --home <stateDir>`
 *   server — system-level: `server --config <server.json> --home <dataDir>`
 *
 * Node's `managedBy: "service"` is written by the caller (the CLI) so the
 * auto-start path never spawns a second core next to a managed one (§13.6).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ServiceRole = "node" | "server";

export interface ExecResult {
  code: number;
  out: string;
  err: string;
}

export type ExecFn = (cmd: string, args: string[], opts?: { input?: string }) => Promise<ExecResult>;

export function execFileFn(cmd: string, args: string[], opts: { input?: string } = {}): Promise<ExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { err += c.toString("utf8"); });
    child.on("error", (e) => resolvePromise({ code: 127, out, err: `${err}${String(e)}` }));
    child.on("close", (code) => resolvePromise({ code: code ?? 1, out, err }));
    child.stdin.end(opts.input ?? "");
  });
}

export interface ArtifactOptions {
  nodeBin: string;
  /** absolute path of dist/cli.js */
  cliPath: string;
  /** node state directory (`--home`), default ~/.rao */
  stateDir: string;
  /** server data directory (`--home` of the server) */
  dataDir?: string;
  /** /etc/rao/server.json or %ProgramData%\rao\server.json */
  serverConfig?: string;
  /** Linux server user / macOS UserName */
  user?: string;
  /** task-scheduler / systemd trigger */
  at?: "logon" | "startup";
  /** account for the Windows task (SYSTEM for startup by default) */
  account?: string;
  /** Windows task name */
  taskName?: string;
}

/** "/" joins for the unix-shaped artifacts, so their snapshots do not change with the host OS */
const unixJoin = (...parts: string[]): string => parts.join("/").replace(/\/+/g, "/");
const quoteArg = (s: string): string => (/\s/.test(s) ? `"${s}"` : s);
const xmlEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/* ------------------------------------------------------------------ *
 * Linux: systemd
 * ------------------------------------------------------------------ */
export function systemdUserUnit(o: ArtifactOptions): string {
  return `[Unit]
Description=rao core (node)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${o.nodeBin} ${o.cliPath} core --quiet --home ${o.stateDir}
Restart=on-failure
RestartSec=5
# exit code 75 = self-heal (server unreachable): Restart=on-failure catches it

[Install]
WantedBy=default.target
`;
}

export function systemdServerUnit(o: ArtifactOptions): string {
  const user = o.user ?? "rao";
  const dataDir = o.dataDir ?? "/var/lib/rao";
  const config = o.serverConfig ?? "/etc/rao/server.json";
  return `[Unit]
Description=rao server
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${o.nodeBin} ${o.cliPath} server --config ${config} --home ${dataDir}
User=${user}
Group=${user}
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6
ReadWritePaths=${dataDir}

[Install]
WantedBy=multi-user.target
`;
}

/* ------------------------------------------------------------------ *
 * macOS: launchd
 * ------------------------------------------------------------------ */
export interface LaunchdOptions extends ArtifactOptions {
  role?: ServiceRole;
  label?: string;
  /** null = LaunchAgent (no UserName key); string = LaunchDaemon UserName */
  userName?: string | null;
}

export function launchdPlist(o: LaunchdOptions): string {
  const role = o.role ?? "node";
  const label = o.label ?? (role === "server" ? "com.rao.server" : "com.rao.core");
  const log = unixJoin(o.stateDir, "core.log");
  const args = role === "server"
    ? [o.nodeBin, o.cliPath, "server", "--config", o.serverConfig ?? "/etc/rao/server.json", "--home", o.dataDir ?? "/var/lib/rao"]
    : [o.nodeBin, o.cliPath, "core", "--quiet", "--home", o.stateDir];
  const userNameKey = o.userName
    ? `  <key>UserName</key><string>${xmlEscape(o.userName)}</string>\n`
    : "";
  const workingDir = role === "server" ? (o.dataDir ?? "/var/lib/rao") : o.stateDir;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(workingDir)}</string>
${userNameKey}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

/* ------------------------------------------------------------------ *
 * Windows: Task Scheduler 1.2 XML
 * ------------------------------------------------------------------ */
export function windowsTaskXml(o: ArtifactOptions & { role: ServiceRole }): string {
  const role = o.role;
  const taskName = o.taskName ?? (role === "server" ? "rao-server" : "rao-core");
  const startup = (o.at ?? (role === "server" ? "startup" : "logon")) === "startup";
  const account = o.account ?? (role === "server" ? "SYSTEM" : userInfo().username);
  const isSystem = startup && (account === "SYSTEM" || /^S-1-5-18$/i.test(account));
  const nodeArgs = role === "server"
    ? `${quoteArg(o.cliPath)} server --config ${quoteArg(o.serverConfig ?? join(o.dataDir ?? o.stateDir, "server.json"))} --home ${quoteArg(o.dataDir ?? o.stateDir)}`
    : `${quoteArg(o.cliPath)} core --quiet --home ${quoteArg(o.stateDir)}`;
  const workingDir = dirname(o.cliPath);
  const triggerXml = startup
    ? `    <BootTrigger>\n      <Enabled>true</Enabled>\n    </BootTrigger>`
    : `    <LogonTrigger>\n      <Enabled>true</Enabled>\n      <UserId>${xmlEscape(account)}</UserId>\n    </LogonTrigger>`;
  const principalXml = isSystem
    ? `    <Principal id="Author">\n      <UserId>S-1-5-18</UserId>\n      <RunLevel>HighestAvailable</RunLevel>\n    </Principal>`
    : `    <Principal id="Author">\n      <UserId>${xmlEscape(account)}</UserId>\n      <LogonType>${startup ? "S4U" : "InteractiveToken"}</LogonType>\n      <RunLevel>${startup ? "HighestAvailable" : "LeastPrivilege"}</RunLevel>\n    </Principal>`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(taskName)} — rao ${role} (managed by rao service install)</Description>
  </RegistrationInfo>
  <Triggers>
${triggerXml}
  </Triggers>
  <Principals>
${principalXml}
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>--headless ${quoteArg(o.nodeBin)} ${nodeArgs}</Arguments>
      <WorkingDirectory>${xmlEscape(workingDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/* ------------------------------------------------------------------ *
 * install / uninstall / control
 * ------------------------------------------------------------------ */
export interface ServiceContext extends Omit<ArtifactOptions, "nodeBin" | "cliPath"> {
  role: ServiceRole;
  nodeBin?: string;
  cliPath?: string;
  platform?: NodeJS.Platform;
  home?: string;
  exec?: ExecFn;
  isRoot?: boolean;
  /** write files and run the manager; false = only report what would be done */
  dryRun?: boolean;
}

export interface ServiceReport {
  role: ServiceRole;
  platform: string;
  artifacts: Array<{ path: string; content: string }>;
  actions: string[];
  notes: string[];
  ok: boolean;
  error?: string;
}

export function defaultServerDataDir(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? join(process.env.ProgramData ?? "C:/ProgramData", "rao") : "/var/lib/rao";
}

export function defaultServerConfigPath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? join(defaultServerDataDir(platform), "server.json") : "/etc/rao/server.json";
}

export async function installService(ctx: ServiceContext): Promise<ServiceReport> {
  const platform = ctx.platform ?? process.platform;
  const exec = ctx.exec ?? execFileFn;
  const home = ctx.home ?? homedir();
  const role = ctx.role;
  const nodeBin = ctx.nodeBin ?? process.execPath;
  const cliPath = ctx.cliPath ?? resolve(process.argv[1] ?? "dist/cli.js");
  const stateDir = ctx.stateDir ?? join(home, ".rao");
  const dataDir = ctx.dataDir ?? defaultServerDataDir(platform);
  const serverConfig = ctx.serverConfig ?? defaultServerConfigPath(platform);
  const base: ArtifactOptions = { nodeBin, cliPath, stateDir, dataDir, serverConfig };
  const report: ServiceReport = { role, platform, artifacts: [], actions: [], notes: [], ok: true };
  const write = (path: string, content: string): void => {
    report.artifacts.push({ path, content });
    if (!ctx.dryRun) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
    }
  };
  const run = async (cmd: string, args: string[]): Promise<boolean> => {
    report.actions.push(`${cmd} ${args.join(" ")}`);
    if (ctx.dryRun) return true;
    const r = await exec(cmd, args);
    if (r.code !== 0) {
      report.ok = false;
      report.error = `${cmd} ${args[0] ?? ""} failed (${r.code}): ${(r.err || r.out).trim().slice(0, 400)}`;
      return false;
    }
    return true;
  };

  if (platform === "linux") {
    if (role === "node") {
      const unit = unixJoin(home, ".config", "systemd", "user", "rao-core.service");
      write(unit, systemdUserUnit(base));
      if (await run("systemctl", ["--user", "daemon-reload"])) {
        await run("systemctl", ["--user", "enable", "--now", "rao-core.service"]);
      }
      report.notes.push(`logout persistence: sudo loginctl enable-linger ${ctx.user ?? userInfo().username}`);
      return report;
    }
    const user = ctx.user ?? "rao";
    const unit = "/etc/systemd/system/rao-server.service";
    write(unit, systemdServerUnit({ ...base, user }));
    if (!ctx.dryRun) {
      const has = await exec("id", ["-u", user]);
      if (has.code !== 0) {
        await run("useradd", ["--system", "--home", dataDir, "--shell", "/usr/sbin/nologin", user]);
      }
      await run("install", ["-d", "-o", user, "-g", user, dataDir]);
    }
    // files created by an earlier root `rao server init` must be owned by
    // the service user; server.json is non-secret config and stays readable
    await run("chown", ["-R", user, dataDir]);
    await run("chmod", ["0644", serverConfig]);
    if (await run("systemctl", ["daemon-reload"])) {
      await run("systemctl", ["enable", "--now", "rao-server.service"]);
    }
    return report;
  }

  if (platform === "darwin") {
    if (role === "node") {
      const user = ctx.user ?? userInfo().username;
      if (ctx.isRoot) {
        const plist = "/Library/LaunchDaemons/com.rao.core.plist";
        write(plist, launchdPlist({ ...base, role: "node", label: "com.rao.core", userName: user }));
        await run("launchctl", ["bootstrap", "system", plist]);
      } else {
        const plist = unixJoin(home, "Library", "LaunchAgents", "com.rao.core.plist");
        write(plist, launchdPlist({ ...base, role: "node", label: "com.rao.core", userName: null }));
        await run("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 501}`, plist]);
        report.notes.push("installed as a LaunchAgent (not root); a LaunchDaemon needs root (DESIGN-V2 §13.3)");
      }
      return report;
    }
    const user = ctx.user ?? "rao";
    const plist = "/Library/LaunchDaemons/com.rao.server.plist";
    write(plist, launchdPlist({ ...base, role: "server", label: "com.rao.server", userName: user }));
    await run("chown", ["-R", user, dataDir]);
    await run("chmod", ["0644", serverConfig]);
    await run("launchctl", ["bootstrap", "system", plist]);
    return report;
  }

  // windows
  const taskName = ctx.taskName ?? (role === "server" ? "rao-server" : "rao-core");
  const xml = windowsTaskXml({ ...base, role, taskName, at: ctx.at, account: ctx.account });
  const xmlPath = join(role === "server" ? dataDir : stateDir, "service", `${taskName}.xml`);
  write(xmlPath, xml);
  if (!ctx.dryRun) {
    // schtasks /XML wants the UTF-16 form the Task Scheduler itself exports
    const { writeFileSync: writeUtf16 } = await import("node:fs");
    writeUtf16(xmlPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]));
  }
  if (await run("schtasks", ["/Create", "/TN", taskName, "/XML", xmlPath, "/F"])) {
    if (role === "server") {
      const added = await run("netsh", ["advfirewall", "firewall", "add", "rule", "name=rao server 9700",
        "dir=in", "action=allow", "protocol=TCP", "localport=9700", `program=${nodeBin}`]);
      if (!added) {
        report.notes.push("firewall rule was not added (needs an elevated prompt); allow TCP 9700 yourself");
      }
      // ProgramData lets every local user read by default; a server data dir
      // holds the identity root and must be restricted (§13.4). Use SIDs so
      // this works on localized Windows.
      const grants = ["*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"];
      const acct = ctx.account;
      if (acct && !/^(SYSTEM|S-1-5-18)$/i.test(acct)) grants.push(`${acct}:(OI)(CI)F`);
      const aclArgs = [dataDir, "/inheritance:r", "/T"];
      for (const g of grants) aclArgs.push("/grant:r", g);
      const aclOk = await run("icacls", aclArgs);
      if (!aclOk) {
        report.notes.push("data directory ACL was not tightened; restrict it to SYSTEM, Administrators and the service account");
      }
    } else {
      await run("schtasks", ["/Run", "/TN", taskName]);
    }
  }
  return report;
}

export async function uninstallService(ctx: ServiceContext): Promise<ServiceReport> {
  const platform = ctx.platform ?? process.platform;
  const exec = ctx.exec ?? execFileFn;
  const role = ctx.role;
  const home = ctx.home ?? homedir();
  const report: ServiceReport = { role, platform, artifacts: [], actions: [], notes: [], ok: true };
  const run = async (cmd: string, args: string[]): Promise<void> => {
    report.actions.push(`${cmd} ${args.join(" ")}`);
    if (ctx.dryRun) return;
    const r = await exec(cmd, args);
    if (r.code !== 0) report.notes.push(`${cmd} exited ${r.code}: ${(r.err || r.out).trim().slice(0, 200)}`);
  };
  if (platform === "linux") {
    const unit = role === "node"
      ? unixJoin(home, ".config", "systemd", "user", "rao-core.service")
      : "/etc/systemd/system/rao-server.service";
    report.artifacts.push({ path: unit, content: "" });
    if (role === "node") {
      await run("systemctl", ["--user", "disable", "--now", "rao-core.service"]);
    } else {
      await run("systemctl", ["disable", "--now", "rao-server.service"]);
    }
    if (!ctx.dryRun) rmSync(unit, { force: true });
    await run("systemctl", role === "node" ? ["--user", "daemon-reload"] : ["daemon-reload"]);
  } else if (platform === "darwin") {
    if (role === "node") {
      const daemon = "/Library/LaunchDaemons/com.rao.core.plist";
      const agent = unixJoin(home, "Library", "LaunchAgents", "com.rao.core.plist");
      if (existsSync(daemon) || ctx.dryRun) await run("launchctl", ["bootout", "system", daemon]);
      if (existsSync(agent) || ctx.dryRun) await run("launchctl", ["bootout", `gui/${process.getuid?.() ?? 501}`, agent]);
      if (!ctx.dryRun) {
        rmSync(daemon, { force: true });
        rmSync(agent, { force: true });
      }
    } else {
      const plist = "/Library/LaunchDaemons/com.rao.server.plist";
      await run("launchctl", ["bootout", "system", plist]);
      if (!ctx.dryRun) rmSync(plist, { force: true });
    }
  } else {
    const taskName = ctx.taskName ?? (role === "server" ? "rao-server" : "rao-core");
    await run("schtasks", ["/End", "/TN", taskName]);
    await run("schtasks", ["/Delete", "/TN", taskName, "/F"]);
    if (role === "server") {
      await run("netsh", ["advfirewall", "firewall", "delete", "rule", "name=rao server 9700"]);
    }
  }
  return report;
}

/** start / stop / restart / query a service through the platform manager */
export async function serviceControl(
  role: ServiceRole,
  action: "start" | "stop" | "restart" | "status",
  ctx: { platform?: NodeJS.Platform; exec?: ExecFn; taskName?: string; dryRun?: boolean } = {},
): Promise<ExecResult & { ok: boolean }> {
  const platform = ctx.platform ?? process.platform;
  const exec = ctx.exec ?? execFileFn;
  const task = ctx.taskName ?? (role === "server" ? "rao-server" : "rao-core");
  if (ctx.dryRun) {
    return { ok: true, code: 0, out: `(${platform} ${role} ${action} ${task})`, err: "" };
  }
  if (platform === "linux") {
    const unit = role === "server" ? "rao-server.service" : "rao-core.service";
    const args = role === "server"
      ? [action === "status" ? "is-active" : action, unit]
      : ["--user", action === "status" ? "is-active" : action, unit];
    const r = await exec("systemctl", args);
    return { ...r, ok: r.code === 0 };
  }
  if (platform === "darwin") {
    const domain = role === "server" ? "system" : `gui/${process.getuid?.() ?? 501}`;
    const label = role === "server" ? "com.rao.server" : "com.rao.core";
    const args = action === "status" ? ["print", `${domain}/${label}`]
      : action === "stop" ? ["bootout", `${domain}/${label}`]
        : ["kickstart", ...(action === "restart" ? ["-k"] : []), `${domain}/${label}`];
    const r = await exec("launchctl", args);
    return { ...r, ok: r.code === 0 };
  }
  if (action === "restart") {
    await exec("schtasks", ["/End", "/TN", task]);
    const r = await exec("schtasks", ["/Run", "/TN", task]);
    return { ...r, ok: r.code === 0 };
  }
  const args = action === "status" ? ["/Query", "/TN", task]
    : action === "stop" ? ["/End", "/TN", task] : ["/Run", "/TN", task];
  const r = await exec("schtasks", args);
  return { ...r, ok: r.code === 0 };
}
