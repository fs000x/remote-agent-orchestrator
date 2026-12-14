/**
 * `rao migrate` — v1.1.x → v2.0.0 state migration (DESIGN-V2 §18).
 *
 * Idempotent: running it again changes nothing. Everything it moves is
 * copied into the new place first and only then removed from the old one;
 * nothing that already exists in the new place is overwritten.
 *
 *   ~/.rao/node-key.json        → core/credentials.json (masterPub → serverPub,
 *                                  enrollmentToken dropped; keypair kept)
 *   ~/.rao/registry-noise.json  → server/server-key.json (the server identity
 *                                  root — without it every node pin breaks)
 *   ~/.rao/nodes-noise.json     → server/nodes.json (revoked:false, createdAt)
 *   ~/.rao/goals/               → state/exec/ (terminal records only)
 *   ~/.rao/master-token         → dropped (admin is an admin-role bundle now)
 *   ~/.rao/nodes.json           → dropped (directory is live over the link)
 *   ~/.rao/daemon.json|.log     → dropped (the daemon does not exist)
 *   config/devices.json         → reported, not touched (it has passwords;
 *                                  the user deletes it after seeing the list)
 *   --runs <dir>                → terminal records imported into state/goals/
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./jsonfile.js";
import { loadConfig, saveConfig } from "./config.js";
import { loadCredentials, saveCredentials, type Credentials } from "./credentials.js";
import { statePaths, type StatePaths } from "./paths.js";

export interface MigrateOptions {
  root?: string;
  /** v1 project runs dir to import terminal goal records from */
  runsDir?: string;
  /** v1 config/devices.json to report (never modified) */
  devicesJson?: string;
}

export interface MigrateReport {
  moved: string[];
  removed: string[];
  importedExec: number;
  importedGoals: number;
  devices: Array<{ id: string; host?: string; user?: string; workspace?: string }>;
  notes: string[];
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const isTerminalV1 = (s: unknown): boolean =>
  ["done", "failed", "timeout", "cancelled", "success", "partial"].includes(String(s));

export async function migrateState(opts: MigrateOptions = {}): Promise<MigrateReport> {
  const paths: StatePaths = statePaths(opts.root);
  const report: MigrateReport = {
    moved: [], removed: [], importedExec: 0, importedGoals: 0, devices: [], notes: [],
  };
  const legacy = {
    nodeKey: join(paths.root, "node-key.json"),
    registryNoise: join(paths.root, "registry-noise.json"),
    nodesNoise: join(paths.root, "nodes-noise.json"),
    masterToken: join(paths.root, "master-token"),
    nodes: join(paths.root, "nodes.json"),
    daemonJson: join(paths.root, "daemon.json"),
    daemonLog: join(paths.root, "daemon.log"),
    goalsDir: join(paths.root, "goals"),
  };

  /* -- nodes.json / nodes-noise.json → server/ -- */
  const serverPaths = {
    key: join(paths.root, "server", "server-key.json"),
    nodes: join(paths.root, "server", "nodes.json"),
  };
  let nodesMigrated = false;
  const oldNodesNoise = await readJson(legacy.nodesNoise);
  if (oldNodesNoise && !existsSync(serverPaths.nodes)) {
    const out: Record<string, Record<string, unknown>> = {};
    const now = Date.now();
    for (const [nid, rec] of Object.entries(oldNodesNoise)) {
      if (typeof rec === "string") {
        // very old format: nodeId → pubBase64
        out[nid] = { roles: ["execute"], pub: rec, createdAt: now, lastSeen: 0, revoked: false };
      } else if (rec && typeof rec === "object") {
        const r = rec as Record<string, unknown>;
        if (typeof r.pub !== "string") continue;
        out[nid] = {
          roles: Array.isArray(r.roles) ? r.roles : ["execute"],
          pub: r.pub,
          createdAt: now,
          lastSeen: 0,
          revoked: r.revoked === true,
        };
      }
    }
    await writeFileAtomic(serverPaths.nodes, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
    report.moved.push(`${legacy.nodesNoise} → ${serverPaths.nodes}`);
    nodesMigrated = true;
  }
  if (existsSync(legacy.nodesNoise) && nodesMigrated) {
    await rm(legacy.nodesNoise, { force: true });
    report.removed.push(legacy.nodesNoise);
  }
  const oldRegistryNoise = await readJson(legacy.registryNoise);
  if (oldRegistryNoise && typeof oldRegistryNoise.priv === "string" &&
      typeof oldRegistryNoise.pub === "string" && !existsSync(serverPaths.key)) {
    await writeFileAtomic(serverPaths.key, `${JSON.stringify({
      priv: oldRegistryNoise.priv, pub: oldRegistryNoise.pub,
    }, null, 2)}\n`, { mode: 0o600 });
    report.moved.push(`${legacy.registryNoise} → ${serverPaths.key}`);
    await rm(legacy.registryNoise, { force: true });
    report.removed.push(legacy.registryNoise);
  }

  /* -- node-key.json → core/credentials.json -- */
  const oldKey = await readJson(legacy.nodeKey);
  let serverUrlFromLegacy: string | null = null;
  if (oldKey) {
    if (typeof oldKey.master === "string" && oldKey.master) serverUrlFromLegacy = oldKey.master;
    else if (typeof oldKey.server === "string" && oldKey.server) serverUrlFromLegacy = oldKey.server;
    const creds = loadCredentials(paths.credentials);
    if (!creds.nodeId && !creds.priv && typeof oldKey.priv === "string" && typeof oldKey.pub === "string") {
      const next: Credentials = {
        ...creds,
        ...(typeof oldKey.nodeId === "string" ? { nodeId: oldKey.nodeId } : {}),
        priv: oldKey.priv,
        pub: oldKey.pub,
        ...(typeof oldKey.masterPub === "string" ? { serverPub: oldKey.masterPub } : {}),
        ...(Array.isArray(oldKey.roles)
          ? {
            roles: oldKey.roles.map(String).flatMap((r) =>
              r === "execute" || r === "initiate" || r === "admin" ? [r as "execute" | "initiate" | "admin"] : []),
          }
          : {}),
      };
      saveCredentials(next, paths.credentials);
      report.moved.push(`${legacy.nodeKey} → ${paths.credentials} (masterPub → serverPub, enrollmentToken dropped)`);
      await rm(legacy.nodeKey, { force: true });
      report.removed.push(legacy.nodeKey);
    } else {
      report.notes.push(`${legacy.nodeKey}: credentials already carry an identity; left untranslated`);
    }
  }

  /* -- files that are simply dropped -- */
  for (const [path, why] of [
    [legacy.masterToken, "admin is an admin-role bundle now"],
    [legacy.nodes, "the node directory is queried over the link"],
    [legacy.daemonJson, "the daemon does not exist in v2"],
    [legacy.daemonLog, "the daemon does not exist in v2"],
  ] as Array<[string, string]>) {
    if (!existsSync(path)) continue;
    await rm(path, { force: true });
    report.removed.push(`${path} (${why})`);
  }

  /* -- config: server.url / node.name from what we just migrated -- */
  try {
    const cfg = await loadConfig(paths.config);
    let changed = false;
    const creds = loadCredentials(paths.credentials);
    if (!cfg.server.url && creds.serverPub && creds.nodeId) {
      // a config that has never been joined adopts the migrated identity
      cfg.node.name = creds.nodeId;
      if (creds.roles) cfg.node.roles = [...creds.roles];
      changed = true;
    }
    if (!cfg.server.url && serverUrlFromLegacy) {
      cfg.server.url = serverUrlFromLegacy;
      changed = true;
    }
    if (changed) {
      await saveConfig(cfg, paths.config);
      report.moved.push(`config updated (${paths.config})`);
    }
  } catch (err) {
    report.notes.push(`config: ${String((err as Error)?.message ?? err)}`);
  }

  /* -- ~/.rao/goals/ → state/exec/ (terminal only) -- */
  if (existsSync(legacy.goalsDir)) {
    await mkdir(paths.exec, { recursive: true });
    for (const name of await readdir(legacy.goalsDir)) {
      if (!name.endsWith(".json")) continue;
      const oldPath = join(legacy.goalsDir, name);
      const rec = await readJson(oldPath);
      if (!rec) continue;
      const status = String(rec.status ?? "");
      if (!isTerminalV1(status)) continue; // running goals cannot be carried over
      const goal = rec.goal as Record<string, unknown> | undefined;
      const goalId = typeof goal?.goalId === "string" ? goal.goalId : name.slice(0, -5);
      const dest = join(paths.exec, `${goalId}.json`);
      if (existsSync(dest)) {
        // already migrated by an earlier run: just drop the old copy
        await rm(oldPath, { force: true });
        continue;
      }
      const events = Array.isArray(rec.events) ? rec.events : [];
      // v1 goal_status names: success/partial stay as they are; "failed" etc
      const execStatus = status === "done" ? "success" : status;
      await writeFileAtomic(dest, JSON.stringify({
        goalId,
        initiatorId: null,
        goal: goal ?? { goalId },
        status: execStatus,
        exitCode: typeof rec.exit === "number" ? rec.exit : null,
        events,
        dropped: 0,
        startedMs: typeof rec.startedMs === "number" ? rec.startedMs : 0,
        finishedMs: typeof rec.finishedMs === "number" ? rec.finishedMs : Date.now(),
      }));
      report.importedExec++;
      await rm(oldPath, { force: true });
    }
    // the directory goes once it is empty; a record still running stays
    let left = 0;
    for (const n of (await readdir(legacy.goalsDir)).filter((x) => x.endsWith(".json"))) {
      left++;
      report.notes.push(`${join(legacy.goalsDir, n)} was running at migration time; left in place`);
    }
    if (left === 0) {
      await rm(legacy.goalsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      report.removed.push(`${legacy.goalsDir} (terminal records moved to ${paths.exec})`);
    }
  }

  /* -- --runs <dir> → state/goals/ (terminal records only) -- */
  if (opts.runsDir && existsSync(opts.runsDir)) {
    await mkdir(paths.goals, { recursive: true });
    for (const name of await readdir(opts.runsDir)) {
      if (!name.endsWith(".json") || name.startsWith("report-") || name.startsWith("dag-")) continue;
      const goalId = name.slice(0, -5);
      const dest = join(paths.goals, `${goalId}.json`);
      if (existsSync(dest)) continue;
      const rec = await readJson(join(opts.runsDir, name));
      if (!rec) continue;
      const state = String(rec.state ?? "");
      if (!isTerminalV1(state)) continue;
      const goal = rec.goal as Record<string, unknown> | undefined;
      if (!goal || typeof goal !== "object") continue;
      const dev = (rec.device ?? {}) as Record<string, unknown>;
      const now = Date.now();
      await writeFileAtomic(dest, JSON.stringify({
        goal,
        device: { id: String(dev.id ?? goal.deviceId ?? "") },
        state: state === "done" ? "done" : state,
        error: rec.error ?? null,
        result: rec.result ?? null,
        events: Array.isArray(rec.events) ? rec.events : [],
        stderrTail: Array.isArray(rec.stderrTail) ? rec.stderrTail : [],
        dispatchedMs: typeof rec.dispatchedMs === "number" ? rec.dispatchedMs : now,
        finishedMs: typeof rec.finishedMs === "number" ? rec.finishedMs : now,
        updatedAt: now,
        origin: null,
      }));
      report.importedGoals++;
    }
    if (report.importedGoals) report.moved.push(`${report.importedGoals} terminal goal record(s) from ${opts.runsDir} → ${paths.goals}`);
  }

  /* -- config/devices.json: report, never modify -- */
  const devPath = opts.devicesJson ?? join(process.cwd(), "config", "devices.json");
  if (existsSync(devPath)) {
    const raw = await readJson(devPath);
    const devices = Array.isArray(raw?.devices) ? raw.devices as Array<Record<string, unknown>> : [];
    report.devices = devices.map((d) => ({
      id: String(d.id ?? "?"),
      host: typeof d.host === "string" ? d.host : undefined,
      user: typeof d.user === "string" ? d.user : undefined,
      workspace: typeof d.workspace === "string" ? d.workspace : undefined,
    }));
    if (report.devices.length) {
      report.notes.push(
        "SSH devices are not carried over: install rao (Node >= 20.19) on each machine, " +
        "join it with a bundle from `rao server bundle`, then delete config/devices.json " +
        "(it holds plaintext passwords and has no use in v2)");
    }
  }
  return finish();

  function finish(): MigrateReport {
    if (report.devices.length || report.moved.length || report.importedExec || report.importedGoals || report.removed.length) {
      if (!report.notes.length) report.notes.push("re-run is safe: migrate is idempotent");
    }
    return report;
  }
}

/** human-readable summary printed by `rao migrate` */
export function formatMigrateReport(r: MigrateReport): string {
  const lines: string[] = [];
  lines.push("rao migrate");
  for (const m of r.moved) lines.push(`  moved:   ${m}`);
  for (const m of r.removed) lines.push(`  dropped: ${m}`);
  if (r.importedExec || r.importedGoals) {
    lines.push(`  imported: exec records ${r.importedExec}, goal records ${r.importedGoals}`);
  }
  if (r.devices.length) {
    lines.push("  SSH devices (NOT migrated — each needs rao installed and a bundle):");
    for (const d of r.devices) {
      lines.push(`    - ${d.id}  ${d.user ?? "?"}@${d.host ?? "?"}${d.workspace ? `  ws=${d.workspace}` : ""}`);
    }
  }
  for (const n of r.notes) lines.push(`  note: ${n}`);
  if (!r.moved.length && !r.removed.length && !r.importedExec && !r.importedGoals && !r.devices.length) {
    lines.push("  nothing to migrate");
  }
  return `${lines.join("\n")}\n`;
}
