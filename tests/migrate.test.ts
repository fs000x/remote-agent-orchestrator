/**
 * `rao migrate` (DESIGN-V2 §18): v1.1.x state → v2 layout, idempotent.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrateState } from "../src/core/migrate.js";
import { statePaths } from "../src/core/paths.js";
import { RunStore } from "../src/orchestrator.js";

let root: string;
let devices: string;
let runs: string;

const json = (path: string, data: unknown): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-migrate-"));
  process.env.RAO_STATE_DIR = root;
  devices = join(root, "project", "config", "devices.json");
  runs = join(root, "project", "runs");
  // --- a v1.1.8 node + server state dir ---
  json(join(root, "node-key.json"), {
    nodeId: "laptop", priv: "PRIV", pub: "PUB", masterPub: "MPUB",
    roles: ["execute", "initiate"], enrollmentToken: "old-enroll",
    master: "10.0.0.5:9700", createdAt: 1,
  });
  json(join(root, "registry-noise.json"), { priv: "SRVPRIV", pub: "SRVPUB" });
  json(join(root, "nodes-noise.json"), {
    "box-a": { pub: "PUB-A", roles: ["execute"] },
    "box-b": { pub: "PUB-B", roles: ["execute", "initiate"], revoked: true },
  });
  writeFileSync(join(root, "master-token"), "tok\n");
  json(join(root, "nodes.json"), { "box-a": { peer: "1.2.3.4" } });
  json(join(root, "daemon.json"), { token: "t" });
  writeFileSync(join(root, "daemon.log"), "log\n");
  json(join(root, "goals", "g-done.json"), {
    goal: { goalId: "g-done", objective: "x" }, status: "success", exit: 0,
    startedMs: 10, finishedMs: 20,
    events: [{ protocol: "rao/1", kind: "result", goalId: "g-done", ts: 20, data: { status: "success" } }],
  });
  json(join(root, "goals", "g-run.json"), {
    goal: { goalId: "g-run", objective: "y" }, status: "running", exit: null,
    startedMs: 10, finishedMs: null, events: [],
  });
  json(join(runs, "old-goal.json"), {
    goal: { protocol: "rao/1", goalId: "old-goal", deviceId: "box-a", objective: "old", agent: "builtin" },
    device: { id: "box-a", host: "1.2.3.4" },
    state: "done", error: null,
    result: { status: "success", summary: "it worked", steps: [], artifacts: [], assumptions: [], steerNotes: [], metrics: {} },
    events: [{ protocol: "rao/1", kind: "result", goalId: "old-goal", ts: 5, data: { status: "success" } }],
    stderrTail: [], dispatchedMs: 1, finishedMs: 2,
  });
  json(join(runs, "live-goal.json"), {
    goal: { protocol: "rao/1", goalId: "live-goal", deviceId: "box-a", objective: "live" },
    state: "running",
  });
  json(devices, {
    settings: { transportMode: "daemon" },
    devices: [{ id: "box-a", host: "192.0.2.10", user: "tester", workspace: "/srv/w", auth: { type: "password", password: "secret" } }],
  });
});

afterEach(() => {
  delete process.env.RAO_STATE_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("rao migrate", () => {
  it("moves identity, server root and registry; drops what v2 does not have", async () => {
    const r = await migrateState({ runsDir: runs, devicesJson: devices });
    const p = statePaths(root);

    const creds = JSON.parse(readFileSync(p.credentials, "utf8"));
    expect(creds).toMatchObject({
      nodeId: "laptop", priv: "PRIV", pub: "PUB", serverPub: "MPUB", roles: ["execute", "initiate"],
    });
    expect(creds.enrollmentToken).toBeUndefined();
    expect(creds.apiToken).toBeTruthy();
    expect(creds.mcpToken).toBeTruthy();
    expect(existsSync(join(root, "node-key.json"))).toBe(false);

    expect(JSON.parse(readFileSync(join(root, "server", "server-key.json"), "utf8")))
      .toEqual({ priv: "SRVPRIV", pub: "SRVPUB" });
    expect(existsSync(join(root, "registry-noise.json"))).toBe(false);
    const nodes = JSON.parse(readFileSync(join(root, "server", "nodes.json"), "utf8"));
    expect(nodes["box-a"]).toMatchObject({ pub: "PUB-A", roles: ["execute"], revoked: false });
    expect(nodes["box-b"]).toMatchObject({ roles: ["execute", "initiate"], revoked: true });
    expect(typeof nodes["box-a"].createdAt).toBe("number");
    expect(existsSync(join(root, "nodes-noise.json"))).toBe(false);

    for (const gone of ["master-token", "nodes.json", "daemon.json", "daemon.log"]) {
      expect(existsSync(join(root, gone)), gone).toBe(false);
    }
    // config took the migrated server address and identity
    const cfg = JSON.parse(readFileSync(p.config, "utf8"));
    expect(cfg.server.url).toBe("10.0.0.5:9700");
    expect(cfg.node.name).toBe("laptop");
    expect(cfg.node.roles).toEqual(["execute", "initiate"]);

    // exec records: terminal only; the running one stays where it was
    expect(r.importedExec).toBe(1);
    const exec = JSON.parse(readFileSync(join(p.exec, "g-done.json"), "utf8"));
    expect(exec).toMatchObject({ goalId: "g-done", status: "success", exitCode: 0, initiatorId: null });
    expect(exec.events).toHaveLength(1);
    expect(existsSync(join(root, "goals", "g-done.json"))).toBe(false);
    expect(existsSync(join(root, "goals", "g-run.json"))).toBe(true);
    expect(r.notes.join("\n")).toMatch(/was running at migration time/);

    // goal records imported from the v1 runs dir: terminal only, loadable as v2 records
    expect(r.importedGoals).toBe(1);
    const store = new RunStore({ goals: p.goals, reports: p.reports, dags: p.dags });
    const rec = await store.loadRecord("old-goal");
    expect(rec).toMatchObject({ state: "done", device: { id: "box-a" }, origin: null });
    expect(rec?.result?.summary).toBe("it worked");
    expect(existsSync(join(p.goals, "live-goal.json"))).toBe(false);

    // devices.json is listed, never modified
    expect(r.devices).toEqual([{ id: "box-a", host: "192.0.2.10", user: "tester", workspace: "/srv/w" }]);
    expect(r.notes.join("\n")).toMatch(/delete config\/devices\.json/);
    expect(readFileSync(devices, "utf8")).toContain('"password": "secret"');
  });

  it("is idempotent: a second run changes nothing and says so", async () => {
    const first = await migrateState({ runsDir: runs, devicesJson: devices });
    expect(first.moved.length).toBeGreaterThan(0);
    const snap = readFileSync(statePaths(root).credentials, "utf8");
    const second = await migrateState({ runsDir: runs, devicesJson: devices });
    expect(second.moved).toEqual([]);
    expect(second.removed).toEqual([]);
    expect(second.importedExec).toBe(0);
    expect(second.importedGoals).toBe(0);
    expect(readFileSync(statePaths(root).credentials, "utf8")).toBe(snap);
    // devices.json is always reported (it is still on disk, still unsafe)
    expect(second.devices).toHaveLength(1);
  });

  it("never overwrites a v2 identity or a server key that already exists", async () => {
    const p = statePaths(root);
    json(p.credentials, { apiToken: "a".repeat(43), mcpToken: "m".repeat(43), nodeId: "new-node", priv: "NEWPRIV", pub: "NEWPUB", serverPub: "NEWSRV" });
    json(join(root, "server", "server-key.json"), { priv: "KEEP", pub: "KEEPPUB" });
    const r = await migrateState({});
    const creds = JSON.parse(readFileSync(p.credentials, "utf8"));
    expect(creds).toMatchObject({ nodeId: "new-node", priv: "NEWPRIV", serverPub: "NEWSRV" });
    expect(JSON.parse(readFileSync(join(root, "server", "server-key.json"), "utf8"))).toEqual({ priv: "KEEP", pub: "KEEPPUB" });
    // the untouched old node-key is reported, not deleted
    expect(r.notes.join("\n")).toMatch(/credentials already carry an identity/);
    expect(existsSync(join(root, "node-key.json"))).toBe(true);
  });

  it("a clean v2 state dir is a no-op", async () => {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    root = mkdtempSync(join(tmpdir(), "rao-migrate-"));
    process.env.RAO_STATE_DIR = root;
    const r = await migrateState({ devicesJson: join(root, "nope.json") });
    expect(r.moved).toEqual([]);
    expect(r.removed).toEqual([]);
    expect(r.importedExec + r.importedGoals).toBe(0);
    expect(r.devices).toEqual([]);
  });
});
