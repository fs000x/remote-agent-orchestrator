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

beforeEach(() => {
  clearToken();
  document.body.innerHTML = "";
  window.location.hash = "";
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
    "/api/config": { node: { name: "laptop", roles: ["initiate"] }, server: { url: null } },
    "/api/env": { env: null },
    "/api/reports?action=list": { reports: [{ file: "report-1.json", successCount: 1, failCount: 0, goals: 1 }] },
    "/api/logs?tail=300": { lines: ["line one", "line two"] },
  };
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (failNext) { const f = failNext; failNext = null; return json(f, false); }
    if (url === "/api/config" && init?.method === "PUT") {
      return json({ config: JSON.parse(String(init.body)), restartRequired: ["executor"] });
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
    await waitFor(() => expect(screen.getByText("exec-1")).toBeTruthy());
    expect(screen.getByText("● 在线")).toBeTruthy();

    fireEvent.click(screen.getByText("Goal"));
    await waitFor(() => expect(screen.getAllByText("exec-1").length).toBeGreaterThan(0));
    expect(screen.getByText("g-123456…")).toBeTruthy();

    fireEvent.click(screen.getByText("日志"));
    await waitFor(() => expect(screen.getByText(/line one/)).toBeTruthy());

    fireEvent.click(screen.getByText("配置"));
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toContain('"laptop"'));
  });

  it("saves the config as a merge patch and shows restartRequired", async () => {
    setToken("t-1");
    render(<App />);
    await waitFor(() => expect(screen.getAllByText("laptop").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByText("配置"));
    await waitFor(() => expect(screen.getByRole("textbox")).toBeTruthy());
    fireEvent.input(screen.getByRole("textbox"), { target: { value: '{"executor":{"maxConcurrentGoals":5}}' } });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(screen.getByText(/需要 rao restart 生效: executor/)).toBeTruthy());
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
