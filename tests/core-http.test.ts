/**
 * CoreService and the local API (DESIGN-V2 §9.1, §9.3, §15.4) over a real
 * loopback socket, with the executor replaced by a fake.
 *
 * The process-level behaviour (single instance, port conflicts, the real
 * `rao core` binary) is scripts/core-verify.mjs; this file is what that
 * script cannot reach: goals through the API, event streams, receipts that
 * survive a restart, and draining while a goal is running.
 */
import { connect } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "../src/protocol.js";
import { statePaths } from "../src/core/paths.js";
import { CoreService } from "../src/core/service.js";
import { LocalApi } from "../src/core/http.js";
import { readRuntime, writeRuntime } from "../src/core/instance.js";
import { Executor, SUCCESS, mkGoal, sleep, waitFor } from "./helpers/executor.js";

let root: string;
let executor: Executor;
let service: CoreService;
let api: LocalApi;
let port: number;
let token: string;
let onDrainCalls: number;

async function boot(over: Record<string, unknown> = {}, webRoot?: string): Promise<void> {
  mkdirSync(join(root, "core"), { recursive: true });
  writeFileSync(join(root, "core", "config.json"), JSON.stringify({
    node: { roles: ["initiate"] },
    server: { url: null },
    executor: { maxConcurrentGoals: 2 },
    core: { localPort: 0, mcpPort: 0, drainTimeoutSec: 1 },
    ...over,
  }));
  service = await CoreService.create({ link: null, transport: executor.transport() });
  service.registry.setNodes([
    { id: "d1", host: "127.0.0.1", user: "u", workspace: "/w", source: "registry", transport: "node", online: true },
  ]);
  api = new LocalApi({ service, onDrain: () => { onDrainCalls++; }, ...(webRoot ? { webRoot } : {}) });
  port = await api.listen(0);
  token = service.creds.apiToken;
  await service.start();
}

async function shutdown(): Promise<void> {
  await api?.close();
  await service?.stop();
  api = null!;
  service = null!;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rao-core-http-"));
  process.env.RAO_STATE_DIR = root;
  executor = new Executor();
  onDrainCalls = 0;
  await boot();
});

afterEach(async () => {
  await shutdown();
  delete process.env.RAO_STATE_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface Call {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

async function call(path: string, init: Call = {}): Promise<{ status: number; json: any; text: string }> {
  const req = () => fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  let res: Response;
  try {
    res = await req();
  } catch {
    // undici may have pooled a keep-alive socket to a port the previous
    // test's server used; one fresh attempt is enough
    res = await req();
  }
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
const anon = (path: string, init: Call = {}) => call(path, { ...init, headers: { ...init.headers, authorization: "" } });

/** one HTTP request over a raw socket — the only way to set the Host line */
function raw(head: string): Promise<number> {
  return new Promise((resolve) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(head));
    let buf = "";
    sock.on("data", (c) => { buf += c; });
    sock.on("close", () => resolve(Number(/ (\d{3}) /.exec(buf)?.[1] ?? 0)));
    sock.setTimeout(3000, () => { sock.destroy(); resolve(0); });
  });
}

interface SseEntry { event: string; data: any }

/** read an event stream until it ends or `cancel()` is called */
function openStream(path: string): { entries: SseEntry[]; ended: Promise<void>; cancel: () => void } {
  const entries: SseEntry[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const ended = (async () => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = "message";
        let data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (data) entries.push({ event, data: JSON.parse(data) });
      }
    }
  })();
  return { entries, ended, cancel: () => { void reader?.cancel(); } };
}

const goalInput = (objective = "do the thing") => ({ deviceIds: ["d1"], goal: { objective } });

async function dispatchRunning(operationId: string, headers?: Record<string, string>): Promise<string> {
  const r = await call("/api/goals", {
    method: "POST", body: { operationId, ...goalInput() }, headers,
  });
  expect(r.status, r.text).toBe(200);
  const goalId = r.json.data.dispatches[0].goalId;
  await waitFor(() => service.orch.getRun(goalId)?.chan !== null, 3000, "session opened");
  return goalId;
}

describe("local API: access", () => {
  it("health is public and identifies the instance", async () => {
    const r = await anon("/api/health");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      ok: true,
      data: { service: "rao-core", instanceId: service.instanceId, draining: false, roles: ["initiate"] },
    });
    expect(JSON.stringify(r.json)).not.toContain(token);
  });

  it("every other route needs the local API token — the MCP token is not it", async () => {
    expect(await anon("/api/node")).toMatchObject({ status: 401, json: { ok: false, error: { code: "AUTH_REQUIRED" } } });
    const mcp = await call("/api/node", { headers: { authorization: `Bearer ${service.creds.mcpToken}` } });
    expect(mcp).toMatchObject({ status: 401, json: { ok: false, error: { code: "LOCAL_TOKEN_INVALID", retryable: false } } });
    // the MCP token reaches no configuration either
    expect((await call("/api/config", { headers: { authorization: `Bearer ${service.creds.mcpToken}` } })).status).toBe(401);
    expect((await anon("/api/goals", { method: "POST", body: { operationId: "x", ...goalInput() } })).status).toBe(401);
    expect(executor.opens).toBe(0);
  });

  it("refuses a Host that is not a loopback name and an Origin that is not the local UI", async () => {
    const head = (host: string, extra = "") =>
      `GET /api/health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n${extra}\r\n`;
    expect(await raw(head(`evil.example:${port}`))).toBe(403);
    expect(await raw(head("127.0.0.1.nip.io:9730"))).toBe(403);
    expect(await raw(head("0.0.0.0:9730"))).toBe(403);
    expect(await raw(head("127.0.0.1:9730"))).toBe(200);
    expect(await raw(head(`localhost:${port}`))).toBe(200);

    const foreign = await call("/api/config", { headers: { origin: "http://evil.example" } });
    expect(foreign).toMatchObject({ status: 403, json: { error: { code: "ORIGIN_REJECTED" } } });
    expect((await call("/api/config", { headers: { origin: `http://127.0.0.1:${port}` } })).status).toBe(200);
    expect((await call("/api/config", { headers: { origin: `http://localhost:${port}` } })).status).toBe(200);
    expect((await call("/api/config", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call("/api/config", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(200);
  });

  it("unknown route 404, wrong method 405, oversized or broken body 400/413", async () => {
    expect((await call("/api/nope")).json.error.code).toBe("METHOD_NOT_FOUND");
    const wrong = await call("/api/config", { method: "DELETE" });
    expect(wrong.status).toBe(405);
    expect(wrong.json.error.message).toMatch(/not allowed on \/api\/config .*GET, PUT/);
    const big = await call("/api/goals", { method: "POST", body: { operationId: "b", ...goalInput(), pad: "x".repeat(1024 * 1024 + 8) } });
    expect(big).toMatchObject({ status: 413, json: { error: { code: "FRAME_TOO_LARGE" } } });
    // the oversized request did not leave the listener in a bad state
    expect((await call("/api/health")).status).toBe(200);
  });
});

describe("goals through the API", () => {
  it("dispatch is idempotent by operationId; a changed request under the same id is refused", async () => {
    const first = await call("/api/goals", { method: "POST", body: { operationId: "op-1", ...goalInput("first") } });
    expect(first.status).toBe(200);
    await waitFor(() => executor.opens === 1, 3000, "session opened");
    expect(first.json).toMatchObject({
      ok: true,
      data: { status: "accepted", operationId: "op-1", dispatches: [{ deviceId: "d1", state: "running" }] },
    });
    const goalId = first.json.data.goalIds[0];

    const again = await call("/api/goals", { method: "POST", body: { operationId: "op-1", ...goalInput("first") } });
    expect(again.json.data).toEqual(first.json.data);
    expect(executor.opens).toBe(1);

    const changed = await call("/api/goals", { method: "POST", body: { operationId: "op-1", ...goalInput("another") } });
    expect(changed).toMatchObject({ status: 409, json: { error: { code: "OPERATION_ID_CONFLICT", retryable: false } } });
    expect(changed.json.error.message).toMatch(/fingerprint mismatch/);

    expect((await call("/api/goals", { method: "POST", body: goalInput() })).status).toBe(400);
    expect((await call("/api/goals", { method: "POST", body: { operationId: "x", deviceIds: ["ghost"], goal: { objective: "y" } } })).json.error.code)
      .toBe("DEVICE_NOT_FOUND");
    const invalid = await call("/api/goals", { method: "POST", body: { operationId: "x", deviceIds: ["d1"], goal: {} } });
    expect(invalid).toMatchObject({ status: 400, json: { error: { code: "INVALID_MESSAGE", details: { issues: [{ path: "goal.objective" }] } } } });
    expect(executor.opens).toBe(1);

    // the goal finishes: status shows the result
    executor.goals.get(goalId)!.push("result", SUCCESS("via the API"));
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    const st = await call(`/api/goals/${goalId}`);
    expect(st.json.data).toMatchObject({ goalId, deviceId: "d1", state: "done", result: { status: "success", summary: "via the API" } });
    expect((await call("/api/goals/no-such-goal")).json.error.code).toBe("GOAL_NOT_FOUND");
  });

  it("lists goals in memory, filtered by state and by the client that dispatched them", async () => {
    const a = await dispatchRunning("l-1", { "x-rao-client": "rao-run" });
    const b = await dispatchRunning("l-2", { "x-rao-client": "ui" });
    executor.goals.get(a)!.push("result", SUCCESS("done a"));
    await service.orch.getRun(a)!.waitTerminal(5000);
    const all = (await call("/api/goals")).json.data.goals as Array<Record<string, unknown>>;
    expect(all.map((g) => g.goalId)).toEqual([b, a]); // newest first
    expect(all[0]).toMatchObject({ state: "running", origin: { client: "ui", session: "" } });
    const running = (await call("/api/goals?state=running")).json.data.goals;
    expect(running.map((g: Record<string, unknown>) => g.goalId)).toEqual([b]);
    const done = (await call("/api/goals?state=done")).json.data.goals;
    expect(done.map((g: Record<string, unknown>) => g.goalId)).toEqual([a]);
    const byClient = (await call("/api/goals?origin=rao-run")).json.data.goals;
    expect(byClient.map((g: Record<string, unknown>) => g.goalId)).toEqual([a]);
  });

  it("steer and cancel take an operationId; a finished goal is a no-op, an unknown one a 404", async () => {
    const goalId = await dispatchRunning("c-1");
    const steer = await call(`/api/goals/${goalId}/steer`, { method: "POST", body: { operationId: "s-1", message: "keep going" } });
    expect(steer.json.data).toMatchObject({ status: "accepted", accepted: true, goalId, operationId: "s-1" });
    expect(executor.steers.at(-1)!.payload).toMatchObject({ type: "steer", message: "keep going" });

    const cancel = await call(`/api/goals/${goalId}/cancel`, { method: "POST", body: { operationId: "k-1", reason: "enough" } });
    expect(cancel.json.data).toMatchObject({ status: "accepted", cancelled: true, goalId, state: "cancelled" });
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    // the same cancel again is the same receipt; a NEW operationId on a finished goal changes nothing
    expect((await call(`/api/goals/${goalId}/cancel`, { method: "POST", body: { operationId: "k-1", reason: "enough" } })).json.data)
      .toEqual(cancel.json.data);
    const late = await call(`/api/goals/${goalId}/cancel`, { method: "POST", body: { operationId: "k-2" } });
    expect(late.json.data).toMatchObject({ cancelled: false, state: "cancelled" });
    const steerLate = await call(`/api/goals/${goalId}/steer`, { method: "POST", body: { operationId: "s-2", message: "late" } });
    expect(steerLate.json.data).toMatchObject({ status: "rejected", accepted: false, state: "cancelled" });

    expect((await call("/api/goals/ghost/steer", { method: "POST", body: { operationId: "s-3", message: "x" } })).status).toBe(404);
    expect((await call(`/api/goals/${goalId}/steer`, { method: "POST", body: { message: "no key" } })).status).toBe(400);
  });

  it("collect returns what is still running as pending, not as a failure", async () => {
    const goalId = await dispatchRunning("p-1");
    const r = await call("/api/collect", { method: "POST", body: { goalIds: [goalId], timeoutMs: 600 } });
    expect(r.json.data).toMatchObject({
      pendingCount: 1, failCount: 0, successCount: 0,
      matrix: [{ goalId, status: "pending", runState: "running" }],
    });
    expect(r.json.data.reportFile).toBeTruthy();
    executor.goals.get(goalId)!.push("result", SUCCESS("finally"));
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    const done = await call("/api/collect", { method: "POST", body: { goalIds: [goalId], timeoutMs: 600 } });
    expect(done.json.data).toMatchObject({ pendingCount: 0, successCount: 1, matrix: [{ goalId, status: "success" }] });
  });

  it("DAG dispatch and status, reports", async () => {
    const d = await call("/api/dags", {
      method: "POST",
      body: {
        operationId: "dag-1",
        nodes: [{ key: "a", deviceId: "d1", goal: mkGoal("dag a") }],
        edges: [],
      },
    });
    expect(d.status).toBe(200);
    const dagId = d.json.data.dagId;
    expect((await call("/api/dags", { method: "POST", body: { operationId: "dag-1", nodes: [{ key: "a", deviceId: "d1", goal: mkGoal("dag a") }], edges: [] } })).json.data.dagId).toBe(dagId);
    expect((await call(`/api/dags/${dagId}`)).json.data).toMatchObject({ dagId, interrupted: false });
    expect((await call("/api/dags/never")).status).toBe(404);
    expect(await call("/api/dags", { method: "POST", body: { operationId: "dag-2", nodes: [], edges: [] } })).toMatchObject({ status: 400 });

    await call("/api/collect", { method: "POST", body: { goalIds: [d.json.data.snapshot.nodes[0].goalId], timeoutMs: 600 } });
    const list = await call("/api/reports?action=list");
    expect(list.json.data.reports.length).toBeGreaterThanOrEqual(1);
    const file = list.json.data.reports.at(-1).file;
    expect((await call(`/api/reports?action=get&file=${encodeURIComponent(file)}`)).status).toBe(200);
    expect((await call("/api/reports?action=get&file=../../devices.json")).json.error.code).toBe("INVALID_MESSAGE");
    expect((await call("/api/reports?action=diff&file=a")).json.error.code).toBe("INVALID_MESSAGE");
  });
});

describe("event stream", () => {
  it("replays the goal's log in order and ends with done", async () => {
    const goalId = await dispatchRunning("s-1");
    const s = openStream(`/api/goals/${goalId}/events`);
    await waitFor(() => s.entries.length >= 2, 3000, "running + started");
    executor.goals.get(goalId)!.push("progress", { phase: "running", stepId: "s1" });
    executor.goals.get(goalId)!.push("result", SUCCESS("streamed"));
    await s.ended;
    expect(s.entries.map((e) => [e.event, e.data.seq])).toEqual([
      ["state", 1], ["event", 2], ["event", 3], ["event", 4], ["state", 5], ["done", 6],
    ]);
    expect(s.entries[0].data).toMatchObject({ type: "state", state: "running" });
    expect(s.entries[1].data.event.kind).toBe("started");
    expect(s.entries[4].data).toMatchObject({ type: "state", state: "done" });
  });

  it("resumes after the last seq a dropped connection saw", async () => {
    const goalId = await dispatchRunning("s-2");
    const s = openStream(`/api/goals/${goalId}/events`);
    await waitFor(() => s.entries.length >= 2, 3000, "running + started");
    s.cancel(); // the connection drops
    executor.goals.get(goalId)!.push("result", SUCCESS("resumed"));
    const resumed = openStream(`/api/goals/${goalId}/events?afterSeq=2`);
    await resumed.ended;
    expect(resumed.entries.map((e) => e.data.seq)).toEqual([3, 4, 5]);
    expect(resumed.entries.at(-1)!.event).toBe("done");
    // afterSeq 0 is the whole log
    const full = openStream(`/api/goals/${goalId}/events`);
    await full.ended;
    expect(full.entries).toHaveLength(5);
  });

  it("a goal no longer in memory comes as one snapshot, then done", async () => {
    const goalId = await dispatchRunning("s-3");
    executor.goals.get(goalId)!.push("result", SUCCESS("old"));
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    service.orch.sweep(Date.now() + 2 * 3_600_000); // evicted from memory
    expect(service.orch.getRun(goalId)).toBeUndefined();
    const s = openStream(`/api/goals/${goalId}/events`);
    await s.ended;
    expect(s.entries.map((e) => e.event)).toEqual(["snapshot", "done"]);
    expect(s.entries[0].data).toMatchObject({ goalId, state: "done", persisted: true, result: { summary: "old" } });
    expect((await anon(`/api/goals/ghost/events`)).status).toBe(401);
  });

  it("needs the token like everything else", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/goals/x/events`);
    expect(res.status).toBe(401);
  });
});

describe("config, environment, logs, devices", () => {
  it("PUT /api/config is a merge patch; only a valid result is written", async () => {
    const before = readFileSync(join(root, "core", "config.json"), "utf8");
    const r = await call("/api/config", { method: "PUT", body: { executor: { maxConcurrentGoals: 3 } } });
    expect(r.status).toBe(200);
    expect(r.json.data).toMatchObject({ config: { executor: { maxConcurrentGoals: 3, agents: ["builtin"] } }, restartRequired: [] });
    expect(JSON.parse(readFileSync(join(root, "core", "config.json"), "utf8")).executor.maxConcurrentGoals).toBe(3);

    const node = await call("/api/config", { method: "PUT", body: { node: { roles: ["execute", "initiate"] } } });
    expect(node.json.data.restartRequired).toEqual(["node"]);

    // RFC 7386: null deletes an object key (so executor.env overrides can be removed)
    const envSet = await call("/api/config", { method: "PUT", body: { executor: { env: { A: "1", B: "2" } } } });
    expect(envSet.json.data.config.executor.env).toEqual({ A: "1", B: "2" });
    const envDel = await call("/api/config", { method: "PUT", body: { executor: { env: { A: null } } } });
    expect(envDel.status).toBe(200);
    expect(envDel.json.data.config.executor.env).toEqual({ B: "2" });

    const typo = await call("/api/config", { method: "PUT", body: { executor: { maxConcurrentGoal: 9 } } });
    expect(typo).toMatchObject({ status: 400, json: { error: { code: "INVALID_MESSAGE", message: "executor.maxConcurrentGoal: unknown key" } } });
    const bad = await call("/api/config", { method: "PUT", body: { core: { localPort: 70000 } } });
    expect(bad.json.error.message).toMatch(/core\.localPort/);
    expect((await call("/api/config", { method: "PUT", body: [1, 2] })).status).toBe(400);
    // nothing invalid reached the file: the last valid state is what is on disk
    expect(JSON.parse(readFileSync(join(root, "core", "config.json"), "utf8")).node.roles).toEqual(["execute", "initiate"]);
    expect(before).toContain('"maxConcurrentGoals":2');
    // secrets of the config: there are none, and the tokens are not in it
    expect((await call("/api/config")).text).not.toContain(service.creds.apiToken);
  });

  it("PUT /api/config reconfigures a running executor without a restart", async () => {
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const policies: Array<{ validate: (goal: unknown, initiator: string | null) => { ok: boolean } }> = [];
    service.executor = {
      reconfigure: (p: { validate: (goal: unknown, initiator: string | null) => { ok: boolean } }) => { policies.push(p); },
      flush: async () => {},
      runningIds: () => [],
      cancelAll: async () => {},
    } as never;
    const r = await call("/api/config", { method: "PUT", body: { executor: { workspace: { allow: [ws], default: ws } } } });
    expect(r.status).toBe(200);
    expect(r.json.data.restartRequired).toEqual([]);
    expect(policies).toHaveLength(1);
    const verdict = policies[0]!.validate({
      protocol: "rao/1", goalId: "g-live", deviceId: "d1", objective: "x", agent: "builtin",
      workspace: ws, plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi" }] },
    }, "init-1");
    expect(verdict.ok).toBe(true);
  });

  it("POST /api/env/refresh stores PATH (and PATHEXT) and nothing else", async () => {
    const ok = await call("/api/env/refresh", { method: "POST", body: { PATH: "/usr/bin:/bin", PATHEXT: ".EXE" } });
    expect(ok.json.data).toMatchObject({ v: 1, PATH: "/usr/bin:/bin", PATHEXT: ".EXE" });
    expect(JSON.parse(readFileSync(join(root, "core", "env.json"), "utf8"))).toMatchObject({ PATH: "/usr/bin:/bin" });
    expect((await call("/api/env")).json.data.env).toMatchObject({ PATH: "/usr/bin:/bin" });

    const secret = await call("/api/env/refresh", { method: "POST", body: { PATH: "/bin", AWS_SECRET_ACCESS_KEY: "x" } });
    expect(secret.status).toBe(400);
    expect((await call("/api/env/refresh", { method: "POST", body: { PATH: "" } })).status).toBe(400);
    expect(readFileSync(join(root, "core", "env.json"), "utf8")).not.toContain("AWS");
  });

  it("POST /api/admin/token/rotate replaces the accepted token at once and persists it", async () => {
    const old = service.creds.apiToken;
    const oldMcp = service.creds.mcpToken;
    const r = await call("/api/admin/token/rotate", { method: "POST", body: { which: "api" } });
    expect(r.json.data).toEqual({ which: "api", rotated: true });
    expect(service.creds.apiToken).not.toBe(old);
    // the token this test's helper still sends is now refused
    expect((await call("/api/node")).json.error.code).toBe("LOCAL_TOKEN_INVALID");
    const fresh = service.creds.apiToken;
    const ok = await fetch(`http://127.0.0.1:${port}/api/node`, { headers: { authorization: `Bearer ${fresh}` } });
    expect(ok.status).toBe(200);
    expect(JSON.parse(readFileSync(join(root, "core", "credentials.json"), "utf8")).apiToken).toBe(fresh);
    // the MCP token is a different value and did not move
    expect(service.creds.mcpToken).toBe(oldMcp);
    const bad = await fetch(`http://127.0.0.1:${port}/api/admin/token/rotate`, {
      method: "POST",
      headers: { authorization: `Bearer ${fresh}`, "content-type": "application/json" },
      body: JSON.stringify({ which: "bogus" }),
    });
    expect(bad.status).toBe(400);
  });

  it("logs are redacted; devices carry no credential", async () => {
    service.log.info("token in flight", { authorization: `Bearer ${service.creds.mcpToken}` });
    await service.log.flush();
    const logs = await call("/api/logs?tail=50");
    expect(logs.json.data.lines.join("\n")).toContain("token in flight");
    expect(logs.text).not.toContain(service.creds.mcpToken);
    expect(logs.text).not.toContain(service.creds.apiToken);

    const devices = await call("/api/devices");
    expect(devices.json.data.devices).toHaveLength(1);
    expect(devices.json.data.devices[0]).toMatchObject({ id: "d1", workspace: "/w" });
    expect(devices.json.data.devices[0].auth).toBeUndefined();
    expect((await call("/api/node")).json.data).toMatchObject({ name: service.cfg.node.name, roles: ["initiate"], server: { url: null } });
    expect((await call("/api/nodes")).json.data).toEqual({ nodes: [], stale: false });
  });
});

describe("drain (§15.4)", () => {
  it("stops taking work, cancels what is still running after the timeout, and tells the owner", async () => {
    const goalId = await dispatchRunning("d-1");
    const d = await call("/api/admin/drain", { method: "POST" });
    expect(d.json).toEqual({ ok: true, data: { draining: true } });
    expect(onDrainCalls).toBe(1);
    expect(service.draining).toBe(true);
    expect((await anon("/api/health")).json.data.draining).toBe(true);

    const late = await call("/api/goals", { method: "POST", body: { operationId: "d-2", ...goalInput() } });
    expect(late).toMatchObject({ status: 503, json: { error: { code: "CORE_DRAINING", retryable: true } } });
    expect((await call("/api/dags", { method: "POST", body: { operationId: "d-3", nodes: [{ key: "a", deviceId: "d1", goal: mkGoal() }], edges: [] } })).status).toBe(503);

    const t0 = Date.now();
    await service.drain();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900); // drainTimeoutSec: 1
    const run = service.orch.getRun(goalId)!;
    expect(run.state).toBe("cancelled");
    expect(String(run.error)).toMatch(/drain timeout/);
    expect(executor.steers.some((s) => s.payload.type === "cancel")).toBe(true);
    expect(service.drain()).toBe(service.drain()); // one drain, however often asked
  });
});

describe("restart", () => {
  it("receipts survive: the same operationId returns the same goalIds, nothing runs twice", async () => {
    const first = await service.dispatch("op-restart", goalInput("once"));
    const goalId = (first.goalIds as string[])[0]!;
    await waitFor(() => service.orch.getRun(goalId)?.chan !== null, 3000, "session opened");
    executor.goals.get(goalId)!.push("result", SUCCESS("first run"));
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    await shutdown();

    await boot();
    const again = await service.dispatch("op-restart", goalInput("once"));
    expect(again.goalIds).toEqual([goalId]);
    expect(executor.opens).toBe(1);
    expect((await service.status(goalId))).toMatchObject({ state: "done", persisted: true });
    await expect(service.dispatch("op-restart", goalInput("twice"))).rejects.toMatchObject({ code: ErrorCode.OperationIdConflict });
  });

  it("a goal left running by the previous core is re-attached on start", async () => {
    const goalId = await dispatchRunning("r-1");
    await service.orch.getRun(goalId)!.persistChain;
    service.orch.getRun(goalId)!.chan!.close(); // the old core is gone
    executor.offline = null;
    await shutdown();

    // the link is "down" at first: recovery must not call the device gone
    await boot();
    const run = service.orch.getRun(goalId);
    expect(run).toBeDefined();
    await waitFor(() => run!.chan !== null, 3000, "re-attached");
    executor.goals.get(goalId)!.push("result", SUCCESS("after restart"));
    await run!.waitTerminal(5000);
    expect(run!.state).toBe("done");
    expect(executor.opens).toBe(1);
    expect(executor.attaches).toBe(1);
  });
});

describe("local UI hosting and join/remote routes", () => {
  it("serves the built SPA with CSP, no token needed for static files", async () => {
    await shutdown();
    const web = join(root, "web");
    mkdirSync(join(web, "assets"), { recursive: true });
    writeFileSync(join(web, "index.html"), '<!doctype html><script type="module" src="/assets/app.js"></script>');
    writeFileSync(join(web, "assets", "app.js"), "console.log('ui');");
    await boot({}, web);
    const index = await fetch(`http://127.0.0.1:${port}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("content-security-policy")).toBe("default-src 'self'; frame-ancestors 'none'");
    expect(await index.text()).toContain("/assets/app.js");
    const js = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    // traversal / unknown paths are not served as files
    expect((await fetch(`http://127.0.0.1:${port}/assets/%2e%2e/%2e%2e/secret`)).status).not.toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/api/nope`)).status).not.toBe(200);
  });

  it("POST /api/join validates the bundle (bad and expired are refused with stable codes)", async () => {
    const bad = await call("/api/join", { method: "POST", body: { bundle: "not-a-bundle" } });
    expect(bad).toMatchObject({ status: 400, json: { error: { code: "JOIN_BUNDLE_INVALID" } } });
    expect((await call("/api/join", { method: "POST", body: {} })).json.error.code).toBe("INVALID_MESSAGE");
    const { x25519Generate } = await import("../src/runtime/noise.mjs");
    const kp = x25519Generate();
    const pub = kp.pub.toString("base64");
    const { encodeJoinBundle, fingerprintOf } = await import("../src/core/join.js");
    const expired = encodeJoinBundle({
      v: 2, srv: "10.0.0.5:9700", pub, fp: fingerprintOf(pub),
      tok: "t".repeat(32), nid: "n1", roles: ["execute"], exp: 1,
    });
    const res = await call("/api/join", { method: "POST", body: { bundle: expired } });
    expect(res).toMatchObject({ status: 400, json: { error: { code: "JOIN_TOKEN_EXPIRED" } } });
  });

  it("/api/remote/<op> needs a link (and gets the server's stable code when refused)", async () => {
    const r = await call("/api/remote/overview", { method: "POST", body: {} });
    expect(r).toMatchObject({ status: 403, json: { error: { code: "ROLE_DENIED" } } });
  });
});

describe("instance discovery (§5.3)", () => {
  it("runtime.json is only trusted when the instance behind it answers", async () => {
    await writeRuntime({
      pid: process.pid, instanceId: service.instanceId, startedAt: service.startedAt,
      version: "test", ports: { local: port, mcp: 0 },
    });
    const { fetchHealth, readRuntime: read } = await import("../src/core/instance.js");
    expect(await read()).toMatchObject({ instanceId: service.instanceId, ports: { local: port } });
    expect(await fetchHealth(port)).toMatchObject({ service: "rao-core", instanceId: service.instanceId });
    // a record of an instance that is not there any more is just stale
    await writeRuntime({ pid: 1, instanceId: "gone", startedAt: 0, version: "x", ports: { local: port, mcp: 0 } });
    expect((await fetchHealth(port))!.instanceId).toBe(service.instanceId);
    // and nothing answers on a free port
    expect(await fetchHealth(port + 7)).toBeNull();
    expect(existsSync(join(root, "core", "runtime.json"))).toBe(true);
  });

  it("a port held by a non-rao program is a PortConflict; the listener is not left half-bound", async () => {
    const { LoopbackListener, PortConflict } = await import("../src/core/instance.js");
    const squatter = await LoopbackListener.bind((_q, s) => { s.end("x"); }, 0);
    await expect(LoopbackListener.bind((_q, s) => { s.end("y"); }, squatter.port))
      .rejects.toBeInstanceOf(PortConflict);
    await squatter.close();
    // released: the same port can be taken again
    const again = await LoopbackListener.bind((_q, s) => { s.end("z"); }, squatter.port);
    expect(again.port).toBe(squatter.port);
    await again.close();
  });
});
