/** @vitest-environment jsdom */
/**
 * UI component tests (DESIGN-V2 §10.4): vitest + @testing-library/preact.
 * The local UI is a plain consumer of the local API, so the tests mock
 * fetch and check what the pages render for a given API answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { App } from "./app";
import { clearToken, initToken, setToken } from "./api";

const json = (data: unknown, ok = true) => Promise.resolve({
  ok,
  status: ok ? 200 : 400,
  json: () => Promise.resolve(ok ? { ok: true, data } : { ok: false, error: data }),
} as unknown as Response);

let routes: Record<string, unknown>;
let failNext: unknown = null;
let lastPut: Record<string, any> | null = null;
let lastBundleCreate: Record<string, any> | null = null;

beforeEach(() => {
  clearToken();
  document.body.innerHTML = "";
  window.location.hash = "";
  lastPut = null;
  lastBundleCreate = null;
  failNext = null;
  routes = {
    "/api/health": {
      service: "rao-core", version: "2.0.0", pid: 42, draining: false,
      roles: ["initiate", "admin"], ports: { local: 9730, mcp: 9731 }, link: { state: "live", connects: 1 },
    },
    "/api/node": {
      nodeId: "laptop", name: "laptop", roles: ["initiate", "admin"],
      server: { url: "10.0.0.5:9700", fingerprint: "rao-fp:AAAA-BBBB-CCCC-DDDD", link: { state: "live", lastError: "" } },
    },
    "/api/nodes": {
      nodes: [{ nodeId: "exec-1", roles: ["execute"], online: true, peer: "10.0.0.6", capabilities: { workspace: "/w" } }],
      stale: false,
    },
    "/api/devices": { devices: [{ id: "exec-1", workspace: "/w", online: true, execution: { executor: true } }] },
    "/api/goals": { goals: [{ goalId: "g-12345678", deviceId: "exec-1", state: "done", origin: { client: "ui", session: "" } }] },
    "/api/config": {
      node: { name: "laptop", roles: ["initiate", "admin"] },
      server: { url: "10.0.0.5:9700" },
      executor: {
        workspace: { allow: ["/old"], default: "/old" },
        initiators: "*", agents: ["builtin"], claudeAutoApprove: false, ensureWorkspace: false,
        maxConcurrentGoals: 2, env: { OLD: "1" },
      },
      core: { localPort: 9730, mcpPort: 9731, autoStart: true, managedBy: "none", drainTimeoutSec: 60 },
    },
    "/api/env": { env: null },
    "/api/reports?action=list": { reports: [{ file: "report-1.json", successCount: 1, failCount: 0, goals: 1 }] },
    "/api/logs?tail=300": { lines: ["line one", "line two"] },
    "/api/remote/overview": {
      version: "2.0.0", linkVersion: 2, fingerprint: "rao-fp:SRV-SRV-SRV-SRV",
      nodes: 1, online: 1, uptimeSec: 12, dataDir: "/var/lib/rao",
      bind: "0.0.0.0:9700", publicAddress: "10.0.0.5:9700",
    },
    "/api/remote/nodes.list": {
      nodes: [{
        nodeId: "laptop", roles: ["initiate", "admin"], online: true, peer: "10.0.0.2",
        remoteVersion: "2.0.0", lastSeen: 1797255000000, revoked: false,
        capabilities: { host: "dev-host", user: "alice", workspace: "/work" },
      }],
    },
    "/api/remote/bundles.list": {
      bundles: [{ bundleId: "01234567-aaaa-bbbb", nodeId: "exec-1", roles: ["execute"], used: false, exp: 1897255000 }],
    },
    "/api/remote/goals.list": {
      goals: [{ goalId: "g-abc", initiatorId: "laptop", targetId: "exec-1", state: "done", dispatchedMs: 1797255000000, lastUpdateMs: 1797255001000 }],
    },
    "/api/remote/audit.tail": {
      lines: [{ ts: "2026-12-14T13:33:38.226Z", event: "server_started", version: "2.0.0" }],
    },
  };
  routes["/api/remote/dashboard"] = {
    overview: routes["/api/remote/overview"],
    nodes: (routes["/api/remote/nodes.list"] as { nodes: unknown[] }).nodes,
    bundles: (routes["/api/remote/bundles.list"] as { bundles: unknown[] }).bundles,
    goals: (routes["/api/remote/goals.list"] as { goals: unknown[] }).goals,
    audit: (routes["/api/remote/audit.tail"] as { lines: unknown[] }).lines,
  };
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (failNext) { const f = failNext; failNext = null; return json(f, false); }
    if (url === "/api/config" && init?.method === "PUT") {
      lastPut = JSON.parse(String(init.body));
      const cur = routes["/api/config"] as Record<string, any>;
      const env = { ...(cur.executor?.env ?? {}) };
      for (const [k, v] of Object.entries((lastPut?.executor?.env ?? {}) as Record<string, unknown>)) {
        if (v === null) delete env[k]; else env[k] = v;
      }
      const merged = {
        ...cur,
        executor: {
          ...cur.executor, ...lastPut?.executor,
          workspace: { ...cur.executor?.workspace, ...lastPut?.executor?.workspace },
          env,
        },
      };
      return json({ config: merged, restartRequired: [] });
    }
    if (url === "/api/join" && init?.method === "POST") {
      return json({
        joined: true, nodeId: "joined-node", roles: ["execute"],
        server: "10.0.0.5:9700", fingerprint: "rao-fp:AAAA-BBBB-CCCC-DDDD",
      });
    }
    if (url === "/api/remote/bundles.create" && init?.method === "POST") {
      lastBundleCreate = JSON.parse(String(init.body));
      return json({
        bundle: "rao-join://test-bundle", bundleId: "b-new",
        nodeId: lastBundleCreate?.nodeId, roles: lastBundleCreate?.roles, exp: 1897255000,
      });
    }
    if (url === "/api/goals" && init?.method === "POST") {
      return json({ goalIds: ["new-goal"], dispatches: [{ goalId: "new-goal", deviceId: "exec-1" }], status: "accepted" });
    }
    const hit = routes[url] ?? routes[url.split("?")[0]!];
    if (hit === undefined) return json({ code: "METHOD_NOT_FOUND", message: `no mock for ${url}` }, false);
    return json(hit);
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("local UI", () => {
  it("shows the token gate when there is no token", () => {
    render(<App />);
    expect(screen.getByText("rao")).toBeTruthy();
    expect(screen.getByPlaceholderText("local API token")).toBeTruthy();
  });

  it("takes the token from the URL fragment and strips it from the address", () => {
    window.location.hash = "#token=abc-DEF_123";
    expect(initToken()).toBe("abc-DEF_123");
    expect(window.location.hash).toBe("");
    // sessionStorage keeps it for the tab
    expect(initToken()).toBe("abc-DEF_123");
  });

  it("renders the node identity, link badge, roles and pages from the API", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    expect(screen.getByText("[initiate,admin]")).toBeTruthy();
    expect(screen.getAllByText("live").length).toBeGreaterThan(0);
    expect(screen.getByText("10.0.0.5:9700")).toBeTruthy();
    // admin role brings the Server page tab
    expect(screen.getByText("Server 管理")).toBeTruthy();

    fireEvent.click(screen.getByText("节点"));
    await waitFor(() => expect(screen.getAllByText("exec-1").length).toBeGreaterThan(0));
    expect(screen.getByText("● 在线")).toBeTruthy();

    fireEvent.click(screen.getByText("Goal"));
    await waitFor(() => expect(screen.getAllByText("exec-1").length).toBeGreaterThan(0));
    expect(screen.getByText("g-123456…")).toBeTruthy();

    fireEvent.click(screen.getByText("日志"));
    await waitFor(() => expect(screen.getByText(/line one/)).toBeTruthy());

    fireEvent.click(screen.getByText("配置"));
    await waitFor(() => expect(screen.getByLabelText(/workspace 白名单/)).toBeTruthy());
  });

  it("edits executor config in the structured form and applies it live", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("配置"));
    const allow = await screen.findByLabelText(/workspace 白名单/) as HTMLTextAreaElement;
    expect(allow.value).toBe("/old");
    fireEvent.input(allow, { target: { value: "/old\n/new" } });
    fireEvent.input(screen.getByLabelText(/默认 workspace/) as HTMLInputElement, { target: { value: "/new" } });
    fireEvent.input(screen.getByLabelText(/executor\.env 覆盖/) as HTMLTextAreaElement, {
      target: { value: '{"NEW":"1","B":"2"}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
    await waitFor(() => expect(screen.getByText(/已保存并立即生效/)).toBeTruthy());
    expect(lastPut?.executor?.workspace).toEqual({ allow: ["/old", "/new"], default: "/new" });
    expect(lastPut?.executor?.env).toEqual({ OLD: null, NEW: "1", B: "2" });
    expect(lastPut?.executor?.maxConcurrentGoals).toBe(2);
  });

  it("blank initiators means * (allow all) and none means [] (deny all)", async () => {
    setToken("t-1");
    const cfg = routes["/api/config"] as Record<string, any>;
    cfg.executor.initiators = [];
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("配置"));
    const initiators = await screen.findByLabelText(/允许的发起方/) as HTMLInputElement;
    expect(initiators.value).toBe("none");
    await waitFor(() => expect((screen.getByRole("button", { name: "保存并应用" }) as HTMLButtonElement).disabled).toBe(false));
    // saving the untouched form keeps [] explicitly
    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
    await waitFor(() => expect(lastPut?.executor?.initiators).toEqual([]));

    // clearing the box is treated as the safe default "*", not deny-all
    await waitFor(() => expect((screen.getByRole("button", { name: "保存并应用" }) as HTMLButtonElement).disabled).toBe(false));
    const box = screen.getByLabelText(/允许的发起方/) as HTMLInputElement;
    fireEvent.input(box, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
    await waitFor(() => expect(lastPut?.executor?.initiators).toBe("*"));
  });

  it("refuses invalid executor.env JSON with a message instead of saving", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("配置"));
    await screen.findByLabelText(/workspace 白名单/);
    fireEvent.input(screen.getByLabelText(/executor\.env 覆盖/) as HTMLTextAreaElement, { target: { value: "not json" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并应用" }));
    await waitFor(() => expect(screen.getByText(/executor\.env JSON 解析失败/)).toBeTruthy());
    expect(lastPut).toBeNull();
  });

  it("Server 管理 shows overview/nodes/ledger/audit and mints a bundle", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("Server 管理"));
    await waitFor(() => expect(screen.getByText("10.0.0.5:9700")).toBeTruthy());
    expect(screen.getByText("rao-link/2", { exact: false })).toBeTruthy();
    expect(screen.getByText("dev-host / alice / /work")).toBeTruthy();
    expect(screen.getByText("g-abc")).toBeTruthy();
    expect(screen.getByText("server_started")).toBeTruthy();
    // audit ts is UTC ISO-8601; the table renders it in local time like the
    // other timestamps on the page (not as the raw "...Z" string)
    expect(screen.getByText(new Date("2026-12-14T13:33:38.226Z").toLocaleString())).toBeTruthy();
    expect(screen.queryByText("2026-12-14T13:33:38.226Z")).toBeNull();

    fireEvent.input(screen.getByPlaceholderText("exec-box"), { target: { value: "exec-2" } });
    fireEvent.click(screen.getByRole("button", { name: "签发" }));
    await waitFor(() => expect(screen.getByDisplayValue("rao-join://test-bundle")).toBeTruthy());
    expect(lastBundleCreate).toMatchObject({ nodeId: "exec-2", roles: ["execute"] });
    expect(screen.getByText(/已签发（只显示这一次）/)).toBeTruthy();
  });

  it("接入 joins through the local API and links to the executor config page", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("button", { name: "接入" }));
    fireEvent.input(await screen.findByPlaceholderText("rao-join://…"), { target: { value: "rao-join://abc" } });
    fireEvent.click(screen.getByRole("button", { name: "接入 server" }));
    await waitFor(() => expect(screen.getByText(/已接入 10\.0\.0\.5:9700/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "去配置 execute 策略" }));
    await waitFor(() => expect(screen.getByLabelText(/workspace 白名单/)).toBeTruthy());
  });

  it("does not show the Server page without the admin role", async () => {
    setToken("t-1");
    routes["/api/node"] = { nodeId: "plain", name: "plain", roles: ["initiate"], server: { url: null, fingerprint: null, link: null } };
    routes["/api/health"] = { service: "rao-core", version: "2.0.0", roles: ["initiate"], pid: 1, draining: false, ports: { local: 1, mcp: 2 }, link: null };
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("plain").length).toBeGreaterThan(0));
    expect(screen.queryByText("Server 管理")).toBeNull();
  });

  it("an invalid token sends the user back to the token gate", async () => {
    setToken("bad");
    failNext = { code: "LOCAL_TOKEN_INVALID", message: "unknown local API token" };
    render(<App />);
    await waitFor(() => expect(screen.getByPlaceholderText("local API token")).toBeTruthy());
  });
});
