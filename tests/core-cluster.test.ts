/**
 * Two cores and a server over real sockets, in one process: the P2
 * acceptance flow in miniature — a fresh node joins with a bundle, the
 * initiator dispatches through the link, the executor runs the goal in
 * process and the result comes back. Also policy rejection and revocation.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer } from "../src/registry/server.js";
import { parseJoinBundle, type JoinBundle } from "../src/core/join.js";
import { CoreService } from "../src/core/service.js";
import { loadConfig, saveConfig } from "../src/core/config.js";
import { loadCredentials, saveCredentials } from "../src/core/credentials.js";
import { Logger } from "../src/core/log.js";
import { statePaths } from "../src/core/paths.js";
import { LocalApi } from "../src/core/http.js";
import { normalizePath } from "../src/core/policy.js";
import { x25519Generate } from "../src/runtime/noise.mjs";

let root: string;
let serverDir: string;
let wsA: string;
let wsB: string;
let server: RegistryServer;
let port: number;
const services: CoreService[] = [];
const apis: LocalApi[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(20);
  expect(pred(), what).toBe(true);
}

function adminCall(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const reqId = randomUUID();
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    const rl = createInterface({ input: sock, terminal: false });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("admin timeout")); }, 5000);
    rl.on("line", (raw) => {
      try {
        const m = JSON.parse(raw);
        if (m.type === "admin-reply" && m.adminReqId === reqId) {
          clearTimeout(timer);
          sock.destroy();
          resolve(m);
        }
      } catch { /* skip */ }
    });
    sock.on("error", reject);
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ cmd: "local-admin", token: server.localAdminToken })}\n`);
      sock.write(`${JSON.stringify({ cmd: "admin", op, params, adminReqId: reqId })}\n`);
    });
  });
}

async function joinAndStart(o: {
  name: string;
  roles: Array<"execute" | "initiate" | "admin">;
  workspace?: string;
  initiators?: string[] | "*";
}): Promise<CoreService> {
  const r = await adminCall("bundles.create", { nodeId: o.name, roles: o.roles });
  expect(r.ok).toBe(true);
  const bundle: JoinBundle = parseJoinBundle(r.data.bundle);
  const rootDir = join(root, "node-" + o.name);
  const paths = statePaths(rootDir);
  mkdirSync(paths.coreDir, { recursive: true });
  const kp = x25519Generate();
  const creds = loadCredentials(paths.credentials);
  creds.nodeId = bundle.nid;
  creds.priv = kp.priv.toString("base64");
  creds.pub = kp.pub.toString("base64");
  creds.serverPub = bundle.pub;
  creds.roles = [...bundle.roles];
  creds.enrollToken = bundle.tok;
  saveCredentials(creds, paths.credentials);
  const cfg = await loadConfig(paths.config);
  cfg.node.name = bundle.nid;
  cfg.node.roles = [...bundle.roles];
  cfg.server.url = bundle.srv;
  cfg.executor.workspace = { allow: o.workspace ? [o.workspace] : [], default: o.workspace ?? "" };
  if (o.initiators) cfg.executor.initiators = o.initiators;
  cfg.core.localPort = 0;
  cfg.core.mcpPort = 0;
  await saveConfig(cfg, paths.config);
  const svc = await CoreService.create({ root: rootDir, logger: new Logger({ file: null, stderr: false }) });
  services.push(svc);
  await svc.start();
  await waitFor(() => svc.link?.linkAlive() === true, 5000, `${o.name} link live (${svc.link?.status().lastError})`);
  return svc;
}

function goal(goalId: string, ws: string, command: string): Record<string, unknown> {
  return {
    protocol: "rao/1", goalId, deviceId: "exec-b", objective: `run ${command}`, agent: "builtin",
    workspace: ws,
    plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command, success: { exitCode: 0 } }] },
    constraints: { timeoutMs: 15000 },
  };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rao-cluster-"));
  serverDir = join(root, "server-data");
  wsA = join(root, "ws-a");
  wsB = join(root, "ws-b");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  server = new RegistryServer({
    dataDir: serverDir, host: "127.0.0.1", port: 0,
    goalAcceptWaitMs: 2000,
    pingMs: 60_000, pongTimeoutMs: 120_000,
  });
  port = await server.start();
});

afterEach(async () => {
  for (const a of apis.splice(0)) await a.close().catch(() => {});
  for (const s of services.splice(0)) await s.stop().catch(() => {});
  server.stop();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("two cores, one server", () => {
  it("a fresh node joins with a bundle; the initiator dispatches and gets the executor's result", async () => {
    const a = await joinAndStart({ name: "init-a", roles: ["initiate"] });
    const b = await joinAndStart({ name: "exec-b", roles: ["execute"], workspace: wsB });
    // the one-time join tokens were discarded on enrollment
    const bPaths = statePaths(join(root, "node-exec-b"));
    expect(JSON.parse(readFileSync(bPaths.credentials, "utf8")).enrollToken).toBeUndefined();

    // the directory reaches the initiator over the link (no devices.json anywhere)
    await a.refreshNodes();
    await waitFor(() => Boolean(a.registry.get("exec-b")), 3000, "exec-b in the directory");
    const devices = await a.listDevices();
    expect(devices.find((d) => d.id === "exec-b")).toMatchObject({
      id: "exec-b", workspace: normalizePath(wsB), online: true,
      execution: { executor: true, initiator: false },
    });
    expect(a.registry.get("init-a")).toBeUndefined(); // a node does not list itself

    const r = await a.dispatch("op-cluster-1", {
      deviceIds: ["exec-b"], goal: goal("ignored-id", wsB, "echo cluster-ok"),
    }, { client: "test", session: "s" });
    const goalId = (r.goalIds as string[])[0]!;
    await waitFor(() => {
      const run = a.orch.getRun(goalId);
      return Boolean(run && run.isTerminal() && run.finalized);
    }, 10_000, "goal finished");
    const st = await a.status(goalId);
    expect(st).toMatchObject({
      goalId, deviceId: "exec-b", state: "done",
      result: { status: "success" },
      origin: { client: "test", session: "s" },
    });
    const events = st.events as Array<{ kind: string; data?: Record<string, unknown> }>;
    expect(events.some((e) => e.kind === "step_result" && JSON.stringify(e.data).includes("cluster-ok"))).toBe(true);

    // both sides persisted their record
    const goalRec = JSON.parse(readFileSync(join(statePaths(join(root, "node-init-a")).goals, `${goalId}.json`), "utf8"));
    expect(goalRec).toMatchObject({ state: "done", result: { status: "success" } });
    const execRec = JSON.parse(readFileSync(join(bPaths.exec, `${goalId}.json`), "utf8"));
    expect(execRec).toMatchObject({ goalId, initiatorId: "init-a", status: "success", exitCode: 0 });

    // the same operationId returns the same receipt
    const again = await a.dispatch("op-cluster-1", {
      deviceIds: ["exec-b"], goal: goal("ignored-id", wsB, "echo cluster-ok"),
    }, { client: "test", session: "s" });
    expect(again.goalIds).toEqual([goalId]);
  }, 20_000);

  it("the executor policy rejects a workspace outside its allow-list and the initiator sees the code", async () => {
    const a = await joinAndStart({ name: "init-p", roles: ["initiate"] });
    await joinAndStart({ name: "exec-b", roles: ["execute"], workspace: wsB });
    await a.refreshNodes();
    await waitFor(() => Boolean(a.registry.get("exec-b")), 3000, "directory");
    const r = await a.dispatch("op-policy", {
      deviceIds: ["exec-b"], goal: goal("x", wsA, "echo nope"),
    }, null);
    const goalId = (r.goalIds as string[])[0]!;
    await waitFor(() => {
      const run = a.orch.getRun(goalId);
      return Boolean(run && run.isTerminal() && run.finalized);
    }, 8000, "goal failed fast");
    const st = await a.status(goalId);
    expect(st.state).toBe("failed");
    expect(String(st.error)).toContain("WORKSPACE_DENIED");
    expect((st.result as { status: string }).status).toBe("failed");
  }, 20_000);

  it("revoking the executor cuts its link; dispatching to it fails with NODE_OFFLINE", async () => {
    const a = await joinAndStart({ name: "init-rv", roles: ["initiate"] });
    const b = await joinAndStart({ name: "exec-b", roles: ["execute"], workspace: wsB });
    await a.refreshNodes();
    await waitFor(() => Boolean(a.registry.get("exec-b")), 3000, "directory");
    const rev = await adminCall("nodes.revoke", { nodeId: "exec-b" });
    expect(rev.ok).toBe(true);
    await waitFor(() => b.link?.status().revoked === true, 3000, "executor's link revoked");
    const r = await a.dispatch("op-revoked", {
      deviceIds: ["exec-b"], goal: goal("x", wsB, "echo nope"),
    }, null);
    const goalId = (r.goalIds as string[])[0]!;
    await waitFor(() => {
      const run = a.orch.getRun(goalId);
      return Boolean(run && run.isTerminal() && run.finalized);
    }, 8000, "goal fails with NODE_OFFLINE");
    const st = await a.status(goalId);
    expect(st.state).toBe("failed");
    expect(String(st.error)).toContain("NODE_OFFLINE");
  }, 20_000);

  it("a running node joins from the local API (no restart); an admin node manages the server over the link", async () => {
    // a core that is not joined yet
    const bareRoot = join(root, "node-bare");
    const barePaths = statePaths(bareRoot);
    mkdirSync(barePaths.coreDir, { recursive: true });
    const cfg = await loadConfig(barePaths.config);
    cfg.core.localPort = 0;
    cfg.core.mcpPort = 0;
    await saveConfig(cfg, barePaths.config);
    const svc = await CoreService.create({ root: bareRoot, logger: new Logger({ file: null, stderr: false }) });
    services.push(svc);
    await svc.start();
    const api = new LocalApi({ service: svc, webRoot: null });
    apis.push(api);
    const apiPort = await api.listen(0);
    const auth = { authorization: `Bearer ${svc.creds.apiToken}`, "content-type": "application/json" };

    // a dispatch before joining fails cleanly (empty directory)
    const early = await fetch(`http://127.0.0.1:${apiPort}/api/goals`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ operationId: "op-early", deviceIds: ["x"], goal: { objective: "x" } }),
    });
    expect(early.status).toBe(404);

    const minted = await adminCall("bundles.create", { nodeId: "late-node", roles: ["initiate", "admin"] });
    expect(minted.ok).toBe(true);
    const joined = await fetch(`http://127.0.0.1:${apiPort}/api/join`, {
      method: "POST", headers: auth,
      body: JSON.stringify({ bundle: minted.data.bundle }),
    });
    const joinedBody = await joined.json() as { ok: boolean; data: Record<string, unknown> };
    expect(joined.status, JSON.stringify(joinedBody)).toBe(200);
    expect(joinedBody.data).toMatchObject({ joined: true, nodeId: "late-node", roles: ["initiate", "admin"] });
    await waitFor(() => svc.link?.linkAlive() === true, 5000, "joined node link live");
    expect(svc.nodeInfo()).toMatchObject({ nodeId: "late-node", roles: ["initiate", "admin"] });
    expect(JSON.parse(readFileSync(barePaths.credentials, "utf8")).enrollToken).toBeUndefined();
    expect(JSON.parse(readFileSync(barePaths.config, "utf8")).server.url).toBe(`127.0.0.1:${port}`);

    // admin frames over the link, via /api/remote/<op>
    const ov = await fetch(`http://127.0.0.1:${apiPort}/api/remote/overview`, { method: "POST", headers: auth, body: "{}" });
    const ovBody = await ov.json() as { ok: boolean; data: Record<string, unknown> };
    expect(ov.status, JSON.stringify(ovBody)).toBe(200);
    expect(ovBody.data).toMatchObject({ fingerprint: server.fingerprint, linkVersion: 2 });
    const nodes = await (await fetch(`http://127.0.0.1:${apiPort}/api/remote/nodes.list`, {
      method: "POST", headers: auth, body: "{}",
    })).json() as { ok: boolean; data: { nodes: Array<{ nodeId: string; online: boolean }> } };
    expect(nodes.data.nodes.find((n) => n.nodeId === "late-node")).toMatchObject({ online: true });
    const tail = await (await fetch(`http://127.0.0.1:${apiPort}/api/remote/audit.tail`, {
      method: "POST", headers: auth, body: JSON.stringify({ n: 50 }),
    })).json() as { ok: boolean; data: { lines: Array<{ event: string; nodeId?: string; op?: string }> } };
    // read-only admin ops are not audited (polling must not flood audit.log)
    expect(tail.data.lines.some((l) => l.event === "admin" && l.nodeId === "late-node")).toBe(false);
    // the UI's one-time bundle issuance response is the only unredacted API
    // output; the logs still never contain the token text
    const mintedUi = await fetch(`http://127.0.0.1:${apiPort}/api/remote/bundles.create`, {
      method: "POST", headers: auth, body: JSON.stringify({ nodeId: "api-exec", roles: ["execute"] }),
    });
    const mintedUiBody = await mintedUi.json() as { ok: boolean; data: { bundle: string; nodeId: string } };
    expect(mintedUi.status, JSON.stringify(mintedUiBody)).toBe(200);
    expect(mintedUiBody.data.bundle.startsWith("rao-join://")).toBe(true);
    expect(parseJoinBundle(mintedUiBody.data.bundle)).toMatchObject({ nid: "api-exec", roles: ["execute"] });
    const tail2 = await (await fetch(`http://127.0.0.1:${apiPort}/api/remote/audit.tail`, {
      method: "POST", headers: auth, body: JSON.stringify({ n: 50 }),
    })).json() as { ok: boolean; data: { lines: Array<{ event: string; nodeId?: string; op?: string }> } };
    expect(tail2.data.lines.some((l) =>
      l.event === "admin" && l.nodeId === "late-node" && l.op === "bundles.create")).toBe(true);
    const logs = await (await fetch(`http://127.0.0.1:${apiPort}/api/logs?tail=200`, { headers: auth })).json() as { data: { lines: string[] } };
    expect(logs.data.lines.join("\n")).not.toContain(mintedUiBody.data.bundle.slice("rao-join://".length));
    const bad = await fetch(`http://127.0.0.1:${apiPort}/api/remote/nope.op`, { method: "POST", headers: auth, body: "{}" });
    expect(bad.status).toBe(400);

    // a node without the admin role is refused the admin frames by the server
    const a = await joinAndStart({ name: "plain-init", roles: ["initiate"] });
    const apiA = new LocalApi({ service: a, webRoot: null });
    apis.push(apiA);
    const portA = await apiA.listen(0);
    const denied = await fetch(`http://127.0.0.1:${portA}/api/remote/overview`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.creds.apiToken}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(403);
    expect((await denied.json() as { error: { code: string } }).error.code).toBe("ROLE_DENIED");
  }, 20_000);
});
