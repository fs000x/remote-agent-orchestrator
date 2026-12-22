/**
 * MCP over HTTP (DESIGN-V2 §9.2) and the stdio bridge.
 *
 * The acceptance item this file exists for: two MCP clients at once, one of
 * them disconnects, and the other still gets the result of the goal — the
 * goal lives in the core, not in the client's process.
 */
import { connect } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { RAO_VERSION } from "../src/version.js";
import { CoreService } from "../src/core/service.js";
import { LocalApi } from "../src/core/http.js";
import { McpHttp } from "../src/core/mcp.js";
import { LoopbackListener } from "../src/core/instance.js";
import { handshake } from "../src/core/client.js";
import { Bridge } from "../src/mcp/bridge.js";
import { Executor, SUCCESS, mkGoal, sleep, waitFor } from "./helpers/executor.js";

let root: string;
let executor: Executor;
let service: CoreService;
let api: LocalApi;
let mcp: McpHttp;
let mcpListener: LoopbackListener;
let mcpPort: number;
let apiPort: number;
let mcpToken: string;
let apiToken: string;
const clients: Client[] = [];

async function boot(): Promise<void> {
  mkdirSync(join(root, "core"), { recursive: true });
  writeFileSync(join(root, "core", "config.json"), JSON.stringify({
    node: { roles: ["initiate"] },
    server: { url: null },
    executor: { maxConcurrentGoals: 4 },
    core: { localPort: 0, mcpPort: 0, drainTimeoutSec: 1 },
  }));
  service = await CoreService.create({ link: null, transport: executor.transport() });
  service.registry.setNodes([
    { id: "d1", host: "127.0.0.1", user: "u", source: "registry", transport: "node", online: true },
    { id: "d2", host: "127.0.0.2", user: "u", source: "registry", transport: "node", online: true },
  ]);
  api = new LocalApi({ service });
  apiPort = await api.listen(0);
  mcp = new McpHttp({ service, uiPort: apiPort, sessionIdleMs: 60_000 });
  mcpListener = await LoopbackListener.bind(mcp.handler, 0);
  mcpPort = mcpListener.port;
  mcp.start();
  mcpToken = service.creds.mcpToken;
  apiToken = service.creds.apiToken;
  await service.start();
}

async function shutdown(): Promise<void> {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await mcp?.close();
  await mcpListener?.close();
  await api?.close();
  await service?.stop();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rao-core-mcp-"));
  process.env.RAO_STATE_DIR = root;
  executor = new Executor();
  await boot();
});

afterEach(async () => {
  await shutdown();
  delete process.env.RAO_STATE_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** a real MCP client over real HTTP; names itself like a host would */
async function connectClient(name = "test-host"): Promise<{ client: Client; sessionId: string }> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${mcpPort}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
  });
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(transport);
  clients.push(client);
  return { client, sessionId: transport.sessionId ?? "" };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text: string }>).map((c) => c.text).join("");
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

const goalInput = (objective = "mcp goal") => ({ deviceIds: ["d1"], goal: { objective, agent: "builtin", plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo x" }] } } });

/** a raw POST to the MCP endpoint, for the guards a client cannot send */
async function rawPost(headers: Record<string, string>, body = "{}"): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body,
  });
  return { status: res.status, text: await res.text() };
}

/** one HTTP request over a raw socket — the only way to set the Host line */
function rawHead(head: string): Promise<number> {
  return new Promise((resolve) => {
    const sock = connect(mcpPort, "127.0.0.1", () => sock.write(head));
    let buf = "";
    sock.on("data", (c) => { buf += c; });
    sock.on("close", () => resolve(Number(/ (\d{3}) /.exec(buf)?.[1] ?? 0)));
    sock.setTimeout(3000, () => { sock.destroy(); resolve(0); });
  });
}

describe("MCP over HTTP: tools", () => {
  it("exposes the 9 tools with their v1 names", async () => {
    const { client } = await connectClient();
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      "devices_list", "remote_cancel", "remote_collect", "remote_dag_status",
      "remote_dispatch", "remote_dispatch_dag", "remote_reports",
      "remote_status", "remote_steer",
    ]);
  });

  it("deviceIds are nodeIds; devices_list never carries a credential", async () => {
    const { client } = await connectClient();
    const res = await call(client, "devices_list");
    expect(res.devices.map((d: { id: string }) => d.id)).toEqual(["d1", "d2"]);
    expect(res.devices[0].execution.is_agent).toBe(false);
  });

  it("remote_dispatch → remote_collect: a finished goal comes back with its result", async () => {
    const { client } = await connectClient();
    const d = await call(client, "remote_dispatch", { operationId: "op-1", ...goalInput() });
    expect(d.status).toBe("accepted");
    const goalId = d.dispatches[0].goalId;
    await waitFor(() => executor.goals.has(goalId), 3000, "goal at the executor");
    executor.goals.get(goalId)!.push("result", SUCCESS("all done"));
    const c = await call(client, "remote_collect", { goalIds: [goalId], timeoutMs: 3000 });
    expect(c).toMatchObject({ successCount: 1, pendingCount: 0, matrix: [{ goalId, status: "success", summary: "all done" }] });
    const st = await call(client, "remote_status", { goalId });
    expect(st).toMatchObject({ goalId, state: "done" });
  });

  it("remote_collect returns a still-running goal as pending, not as a failure", async () => {
    const { client } = await connectClient();
    const d = await call(client, "remote_dispatch", { operationId: "op-p", ...goalInput() });
    const goalId = d.dispatches[0].goalId;
    const c = await call(client, "remote_collect", { goalIds: [goalId], timeoutMs: 400 });
    expect(c).toMatchObject({ pendingCount: 1, failCount: 0, matrix: [{ goalId, status: "pending" }] });
    executor.goals.get(goalId)!.push("result", SUCCESS("later"));
    await service.orch.getRun(goalId)!.waitTerminal(5000);
    // the same operationId is not needed for a read: ask again
    const again = await call(client, "remote_collect", { goalIds: [goalId], timeoutMs: 1500 });
    expect(again).toMatchObject({ successCount: 1, pendingCount: 0 });
    expect(again.matrix[0]).toMatchObject({ status: "success", summary: "later" });
  });

  it("a mutating tool needs an operationId; errors stay in the result payload", async () => {
    const { client } = await connectClient();
    const missing = await client.callTool({ name: "remote_dispatch", arguments: goalInput() as never });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/operationId/i);
    expect(executor.opens).toBe(0);

    const unknown = await call(client, "remote_status", { goalId: "nope" });
    expect(unknown.error).toContain("no such goalId");
    const badSteer = await call(client, "remote_steer", { operationId: "s", goalId: "nope", message: "x" });
    expect(badSteer).toMatchObject({ code: "GOAL_NOT_FOUND" });
  });

  it("shares the operationId ledger with the local API: the same key means the same goal from either side", async () => {
    const { client } = await connectClient();
    const args = { operationId: "shared-op", ...goalInput("shared") };
    const viaMcp = await call(client, "remote_dispatch", args);
    const goalId = viaMcp.dispatches[0].goalId;
    // the same request over the local API (the UI / rao run)
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/goals`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    const viaApi = (await res.json()) as { ok: boolean; data: { goalIds: string[] } };
    expect(viaApi.ok).toBe(true);
    expect(viaApi.data.goalIds).toEqual([goalId]);
    await waitFor(() => executor.opens === 1, 3000, "only one session opened");
    await sleep(100);
    expect(executor.opens).toBe(1);
    // and a different request under the same key is refused on either side
    const conflict = await call(client, "remote_dispatch", { ...args, goal: { ...args.goal, objective: "changed" } });
    expect(conflict).toMatchObject({ code: "OPERATION_ID_CONFLICT", retryable: false });
  });

  it("records who dispatched each goal: clientInfo name and session id", async () => {
    const a = await connectClient("zcode-host");
    const b = await connectClient("claude-code");
    const da = await call(a.client, "remote_dispatch", { operationId: "o-a", ...goalInput("from a") });
    const db = await call(b.client, "remote_dispatch", { operationId: "o-b", ...goalInput("from b") });
    const ga = (await call(a.client, "remote_status", { goalId: da.dispatches[0].goalId })).origin;
    expect(ga).toEqual({ client: "zcode-host", session: a.sessionId });
    expect(ga.session).toBeTruthy();
    const gb = (await call(b.client, "remote_status", { goalId: db.dispatches[0].goalId })).origin;
    expect(gb).toEqual({ client: "claude-code", session: b.sessionId });
    expect(ga.session).not.toBe(gb.session);
    // filterable in the local API
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/goals?origin=claude-code`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    const list = ((await res.json()) as { data: { goals: Array<{ goalId: string }> } }).data.goals;
    expect(list.map((g) => g.goalId)).toEqual([db.dispatches[0].goalId]);
  });

  it("two clients at once; one disconnects and the other still gets the result", async () => {
    const a = await connectClient("host-a");
    const b = await connectClient("host-b");
    // both see the same list and the same goals
    const d = await call(a.client, "remote_dispatch", { operationId: "op-shared", ...goalInput("survives") });
    const goalId = d.dispatches[0].goalId;
    await waitFor(() => executor.goals.has(goalId), 3000, "goal at the executor");
    expect((await call(b.client, "remote_status", { goalId })).goalId).toBe(goalId);
    // host A goes away mid-goal
    await a.client.close();
    clients.splice(clients.indexOf(a.client), 1);
    // the goal keeps running and B can still drive it
    const steer = await call(b.client, "remote_steer", { operationId: "op-steer", goalId, message: "keep going" });
    expect(steer).toMatchObject({ accepted: true });
    executor.goals.get(goalId)!.push("result", SUCCESS("survived the disconnect"));
    const done = await call(b.client, "remote_collect", { goalIds: [goalId], timeoutMs: 3000 });
    expect(done.matrix[0]).toMatchObject({ goalId, status: "success", summary: "survived the disconnect" });
    // B can also cancel another goal of its own
    const d2 = await call(b.client, "remote_dispatch", { operationId: "op-b2", ...goalInput("cancel me") });
    const g2 = d2.dispatches[0].goalId;
    await waitFor(() => executor.goals.has(g2), 3000, "second goal");
    const cancel = await call(b.client, "remote_cancel", { operationId: "op-c", goalId: g2, reason: "stop" });
    expect(cancel).toMatchObject({ cancelled: true, state: "cancelled" });
  });

  it("DAG dispatch, status, reports", async () => {
    const { client } = await connectClient();
    const r = await call(client, "remote_dispatch_dag", {
      operationId: "dag-op",
      nodes: [
        { key: "a", deviceId: "d1", goal: mkGoal("a") },
        { key: "b", deviceId: "d2", goal: mkGoal("b") },
      ],
      edges: [["a", "b"]],
    });
    expect(r.dagId).toBeTruthy();
    const st = await call(client, "remote_dag_status", { dagId: r.dagId });
    expect(st.dagId).toBe(r.dagId);
    expect((await call(client, "remote_dag_status", { dagId: "none" })).error).toContain("no such dagId");
    expect(await call(client, "remote_reports", { action: "list" })).toMatchObject({ reports: [] });
  });
});

describe("MCP over HTTP: guards and sessions", () => {
  it("needs the MCP token; the local API token is not accepted", async () => {
    expect((await rawPost({ authorization: "" }, "{}")).status).toBe(401);
    expect((await rawPost({ authorization: `Bearer ${apiToken}` }, "{}")).status).toBe(401);
    expect((await rawPost({}, "{}")).status).toBe(400); // authorized, but no session for a bare POST
  });

  it("refuses a foreign Host and a foreign Origin; accepts the local UI's origin", async () => {
    const u = `http://127.0.0.1:${mcpPort}/mcp`;
    const head = (host: string) =>
      `POST /mcp HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${mcpToken}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`;
    expect(await rawHead(head(`evil.example:${mcpPort}`))).toBe(403);
    expect(await rawHead(head(`127.0.0.1:${mcpPort}`))).toBe(400); // loopback Host passed, body has no session
    expect((await rawPost({ origin: "http://evil.example" })).status).toBe(403);
    expect((await rawPost({ origin: `http://127.0.0.1:${apiPort}` })).status).toBe(400);
    expect((await rawPost({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  });

  it("a session is opened by initialize, found by Mcp-Session-Id, closed by DELETE; unknown ids get 404", async () => {
    const { client, sessionId } = await connectClient();
    expect(sessionId).toBeTruthy();
    expect(mcp.sessionCount).toBe(1);
    // a non-initialize request with an unknown session id: the client must re-initialize
    const init = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } },
    });
    expect((await rawPost({ "mcp-session-id": "00000000-0000-0000-0000-000000000000" }, init)).status).toBe(404);
    // a non-initialize request without a session id is a 400, not a new session
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect((await rawPost({}, list)).status).toBe(400);
    expect(mcp.sessionCount).toBe(1);
    // DELETE ends the session
    const del = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${mcpToken}`, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" },
    });
    expect(del.status).toBe(200);
    await waitFor(() => mcp.sessionCount === 0, 2000, "session removed");
    // the client's session is gone: the next call fails and it has to reconnect
    await expect(client.listTools()).rejects.toThrow();
  });

  it("drops sessions nobody has used for a while", async () => {
    let now = 1_000_000;
    const idle = new McpHttp({ service, sessionIdleMs: 1000, now: () => now });
    const l = await LoopbackListener.bind(idle.handler, 0);
    idle.start();
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${l.port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
      });
      const c = new Client({ name: "soon-idle", version: "1" });
      await c.connect(transport);
      clients.push(c);
      await waitFor(() => idle.sessionCount === 1, 2000, "session opened");
      now += 1001;
      expect(idle.sweep()).toBe(1);
      expect(idle.sessionCount).toBe(0);
    } finally {
      await idle.close();
      await l.close();
    }
  });

  it("a session-less non-initialize POST gets 400 without spawning a transport or a warning", async () => {
    // the host pipelined notifications/initialized or tools/list before the
    // initialize response's Mcp-Session-Id came back. Before the fix this
    // opened a fresh uninitialized transport per line → "mcp session error:
    // Bad Request: Server not initialized" in the core log.
    const list = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect((await rawPost({}, list)).status).toBe(400);
    const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect((await rawPost({}, note)).status).toBe(400);
    await sleep(50);
    expect(mcp.sessionCount).toBe(0);
    expect(service.log.tailLines(200).some((l) => l.includes("Server not initialized"))).toBe(false);
    expect(service.log.tailLines(200).some((l) => l.includes("mcp session opened"))).toBe(false);
  });

  it("a huge request body is refused without breaking the listener", async () => {
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(1024 * 1024 + 16) } });
    const r = await rawPost({}, huge);
    expect(r.status).toBe(413);
    expect((await connectClient()).sessionId).toBeTruthy();
  });

  it("rotating the MCP token cuts off the old value at once", async () => {
    await service.rotateToken("mcp");
    expect((await rawPost({}, "{}")).status).toBe(401); // rawPost still sends the old token
    const fresh = service.creds.mcpToken;
    const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${fresh}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: "{}",
    });
    expect(res.status).toBe(400); // authorized, just no session: the new value works
  });
});

/** drive the stdio bridge in-process with pipes instead of the process stdio */
function mkBridge(opts: { token?: string; handshake?: ReturnType<typeof handshake>; log?: string[] } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const warnings = opts.log ?? [];
  const bridge = new Bridge({
    port: mcpPort,
    token: opts.token ?? mcpToken,
    handshake: opts.handshake ?? { ok: true },
    input,
    output,
    log: (l) => warnings.push(l),
  });
  const lines: any[] = [];
  const rl = createInterface({ input: output, terminal: false, crlfDelay: Infinity });
  rl.on("line", (l) => { try { lines.push(JSON.parse(l)); } catch { lines.push({ raw: l }); } });
  const send = (msg: unknown): void => { input.write(`${JSON.stringify(msg)}\n`); };
  const done = bridge.run();
  return { send, lines, done, input, warnings };
}

describe("stdio bridge (rao mcp)", () => {
  it("forwards stdio ↔ HTTP: initialize, tools/list, a mutating call, and notifications get no answer", async () => {
    const b = mkBridge();
    b.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "stdio-host", version: "9" } },
    });
    await waitFor(() => b.lines.some((m) => m.id === 1), 5000, "initialize answer");
    const init = b.lines.find((m) => m.id === 1);
    expect(init.result.protocolVersion).toBeTruthy();
    expect(init.result.serverInfo.name).toBe("remote-agent-orchestrator");
    // the notification that completes initialization: no id, so no answer
    b.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    b.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 2), 5000, "tools/list answer");
    expect(b.lines.find((m) => m.id === 2).result.tools).toHaveLength(9);

    b.send({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "remote_dispatch", arguments: { operationId: "bridge-op", ...goalInput("via bridge") } },
    });
    await waitFor(() => b.lines.some((m) => m.id === 3), 5000, "dispatch answer");
    const text = b.lines.find((m) => m.id === 3).result.content[0].text;
    const dispatched = JSON.parse(text);
    expect(dispatched.status).toBe("accepted");
    const goalId = dispatched.dispatches[0].goalId;
    expect(service.orch.getRun(goalId)?.origin?.client).toBe("stdio-host");
    expect(b.lines.filter((m) => m.id === undefined)).toHaveLength(0);
    b.input.end();
    expect(await b.done).toBe(0);
    // the session was closed on the way out
    await waitFor(() => mcp.sessionCount === 0, 2000, "session closed");
  });

  it("pipelined initialize + initialized + tools/list: later lines wait for the session id", async () => {
    const b = mkBridge();
    // exactly how a host that does not wait for the initialize answer writes
    b.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "pipe-host", version: "1" } } });
    b.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    b.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 1) && b.lines.some((m) => m.id === 2), 5000, "both answers");
    const list = b.lines.find((m) => m.id === 2);
    expect(list.error).toBeUndefined();
    expect(list.result.tools).toHaveLength(9);
    expect(b.lines.filter((m) => m.error)).toHaveLength(0);
    expect(service.log.tailLines(200).some((l) => l.includes("Server not initialized"))).toBe(false);
    b.input.end();
    expect(await b.done).toBe(0);
  });

  it("bridge re-initializes transparently after the core forgets the session (core restart)", async () => {
    // a host session that started before the core restarted: its bridge still
    // holds the old Mcp-Session-Id, the core answers 404 Session not found.
    // The bridge must open a fresh core session itself and retry the call —
    // the host never sees the error and never has to restart.
    const b = mkBridge();
    b.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "host-across-restart", version: "1" } } });
    await waitFor(() => b.lines.some((m) => m.id === 1), 5000, "initialized");
    b.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    b.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 2), 5000, "first tools/list");

    // forget every core session, as a core restart does
    for (const id of [...(mcp as unknown as { sessions: Map<string, unknown> }).sessions.keys()]) {
      (mcp as unknown as { sessions: Map<string, unknown> }).sessions.delete(id);
    }
    expect(mcp.sessionCount).toBe(0);

    b.send({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 3), 5000, "tools/list after core restart");
    const after = b.lines.find((m) => m.id === 3);
    expect(after.error).toBeUndefined();
    expect(after.result.tools).toHaveLength(9);
    expect(mcp.sessionCount).toBe(1); // a fresh core session was opened
    expect(b.warnings.some((w) => w.includes("core session expired; re-initialized"))).toBe(true);
    b.input.end();
    expect(await b.done).toBe(0);
  });

  it("a host re-initialize on the same stdio session starts a fresh core session", async () => {
    const b = mkBridge();
    b.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "host", version: "1" } } });
    await waitFor(() => b.lines.some((m) => m.id === 1), 5000, "initialized");
    b.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    b.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 2), 5000, "tools/list");
    b.send({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "host", version: "1" } } });
    await waitFor(() => b.lines.some((m) => m.id === 3), 5000, "re-initialize");
    expect(b.lines.find((m) => m.id === 3).result).toBeTruthy();
    b.send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 4), 5000, "tools/list after host re-init");
    expect(b.lines.find((m) => m.id === 4).error).toBeUndefined();
    expect(mcp.sessionCount).toBe(1);
    b.input.end();
    expect(await b.done).toBe(0);
  });

  it("bad input: a malformed line is a parse error, an unreachable core is a retryable error", async () => {
    const b = mkBridge();
    b.input.write("{ not json\n");
    await waitFor(() => b.lines.length === 1, 2000, "parse error");
    expect(b.lines[0]).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    b.input.end();
    expect(await b.done).toBe(0);

    // nothing listens on that port: the host gets an error it can retry, not a hang
    const out = new PassThrough();
    const lines: any[] = [];
    const input = new PassThrough();
    const bridge = new Bridge({ port: 1, token: "x", handshake: { ok: true }, input, output: out, log: () => {} });
    createInterface({ input: out, terminal: false }).on("line", (l) => lines.push(JSON.parse(l)));
    const done = bridge.run();
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} })}\n`);
    await waitFor(() => lines.length === 1, 5000, "unreachable answer");
    expect(lines[0]).toMatchObject({ id: 7, error: { data: { retryable: true } } });
    input.end();
    expect(await done).toBe(0);
  });

  it("a dead read pump exits 3 — the host sees EOF instead of waiting forever", async () => {
    const b = mkBridge();
    b.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    await waitFor(() => b.lines.length === 1, 3000, "initialized");
    b.input.destroy(new Error("pump died"));
    expect(await b.done).toBe(3);
  });

  it("version handshake (§15.4): reads pass with one warning, writes are refused with `rao restart`", async () => {
    const warnings: string[] = [];
    const gate = handshake("1.1.9", "1.10.0"); // a CLI newer than the core, same major
    expect(gate.ok).toBe(false);
    const b = mkBridge({ handshake: gate, log: warnings });
    b.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "new-cli", version: "2" } } });
    await waitFor(() => b.lines.some((m) => m.id === 1), 5000, "initialize passes (a read)");
    b.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => b.lines.some((m) => m.id === 2), 5000, "tools/list passes (a read)");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/newer than the running core.*rao restart/);
    b.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "remote_dispatch", arguments: { operationId: "v", ...goalInput() } } });
    await waitFor(() => b.lines.some((m) => m.id === 3), 3000, "write refused");
    const refused = b.lines.find((m) => m.id === 3);
    expect(refused.error.message).toMatch(/rao restart/);
    expect(refused.error.data).toMatchObject({ code: "UNSUPPORTED_VERSION", retryable: false });
    expect(executor.opens).toBe(0);
    // a read-only tool still works under the old core
    b.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "devices_list", arguments: {} } });
    await waitFor(() => b.lines.some((m) => m.id === 4), 3000, "read tool passes");
    expect(b.lines.find((m) => m.id === 4).result.content[0].text).toContain("d1");
    b.input.end();
    expect(await b.done).toBe(0);
  });
});

describe("handshake", () => {
  it("same major and CLI not newer -> ok; newer CLI or different major -> refused", () => {
    expect(handshake(RAO_VERSION, RAO_VERSION)).toEqual({ ok: true });
    expect(handshake("1.2.0", "1.1.9")).toEqual({ ok: true }); // CLI older: everything it knows, the core knows
    expect(handshake("1.1.9", "1.1.9")).toEqual({ ok: true });
    const newer = handshake("1.1.9", "1.10.0");
    expect(newer.ok).toBe(false);
    if (!newer.ok) expect(newer.reason).toMatch(/newer than the running core/);
    const major = handshake("1.9.0", "2.0.0");
    expect(major.ok).toBe(false);
    if (!major.ok) expect(major.reason).toMatch(/different major/);
    expect(handshake("garbage", "1.0.0").ok).toBe(false);
  });
});
