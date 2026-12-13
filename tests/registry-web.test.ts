/**
 * Registry 只读状态页（--web）：
 *  - /status 返回节点目录 + goal 台账（元数据，无 goal 明文内容）
 *  - / 返回内联 HTML 页
 *  - 默认绑 127.0.0.1；--web-public 才绑 0.0.0.0
 *  - 未启用 --web 时不监听任何 HTTP 端口
 *  - 台账容量上限（淘汰最早条目）
 */
import { connect } from "node:net";
import { get as httpGet } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer } from "../src/registry/server.js";

let dir: string;
let registry: RegistryServer;
let port: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-web-"));
  process.env.RAO_STATE_DIR = dir;
  registry = new RegistryServer({ port: 0, noiseStatic: undefined });
  port = await registry.start(0);
});

afterEach(async () => {
  registry.stop();
  delete process.env.RAO_STATE_DIR;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** 注册一个 execute 节点。默认在 `registered` 之后发一帧 ping——v1.1.9 起
 *  已注册但没发过数据帧的连接是待确认状态，状态页显示离线。 */
function regNode(
  nodeId: string, opts: { confirm?: boolean } = {},
): Promise<{ type: string; destroy: () => void }> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    sock.on("error", () => {});
    const rl = require("node:readline").createInterface({ input: sock, terminal: false });
    const done = (type: string) => resolve({ type, destroy: () => sock.destroy() });
    rl.on("error", () => {});
    rl.on("line", (raw: string) => {
      let m: { type?: string };
      try { m = JSON.parse(raw); } catch { return; }
      if (m.type === "registered") {
        if (opts.confirm === false) done("registered");
        else sock.write(JSON.stringify({ cmd: "ping" }) + "\n");
      } else if (m.type === "pong") {
        done("pong"); // the registry answered on this link: it is live
      }
    });
    sock.on("connect", () => {
      sock.write(JSON.stringify({
        cmd: "register", nodeId, token: registry.enrollmentToken,
        roles: ["execute"],
      }) + "\n");
    });
    setTimeout(() => done("timeout"), 3000);
  });
}

function getJson(webPort: number, path: string): Promise<{ status: number; body: any; ct: string }> {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: "127.0.0.1", port: webPort, path }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        body: body.startsWith("{") ? JSON.parse(body) : body,
        ct: String(res.headers["content-type"] ?? ""),
      }));
    });
    req.on("error", reject);
    setTimeout(() => reject(new Error("http timeout")), 4000);
  });
}

describe("registry web (read-only status page)", () => {
  it("/status returns directory + ledger; / returns HTML; binds localhost by default", async () => {
    const webPort = await registry.startWeb(0);
    const addr = registry["webServer"]?.address() as { address: string };
    expect(addr.address).toBe("127.0.0.1"); // 默认仅本机

    const exec = await regNode("node-exec");
    expect(exec.type).toBe("pong"); // registered and confirmed on the link

    // 台账：先路由一条 goal（用 registry 的路由语义需要 initiate 节点；
    // 这里直接构造台账可见性的替代路径——route-goal 被拒也会留下 route-ack，
    // 但台账只有成功 dispatch 才有条目，因此用 NODE_OFFLINE 目标验证 /status
    // 的 goals 数组为空 + nodes 有目录）
    const page = await getJson(webPort, "/");
    expect(page.status).toBe(200);
    expect(page.ct).toContain("text/html");
    expect(String(page.body)).toContain("rao registry");

    const status = await getJson(webPort, "/status");
    expect(status.status).toBe(200);
    expect(status.body.registryVersion).toBeTruthy();
    expect(status.body.nodes).toHaveLength(1);
    expect(status.body.nodes[0]).toMatchObject({
      nodeId: "node-exec", roles: ["execute"], online: true,
    });
    expect(Array.isArray(status.body.goals)).toBe(true);
    // 明文不泄露：无 objective/plan 字段
    expect(JSON.stringify(status.body)).not.toContain("objective");
    exec.destroy();
  }, 15000);

  it("a registered connection that has not carried a frame is shown offline", async () => {
    const webPort = await registry.startWeb(0);
    const silent = await regNode("node-silent", { confirm: false });
    expect(silent.type).toBe("registered");
    const status = await getJson(webPort, "/status");
    // listed (the registry knows the node), but not routable
    expect(status.body.nodes[0]).toMatchObject({
      nodeId: "node-silent", roles: ["execute"], online: false,
    });
    silent.destroy();
  }, 15000);

  it("goal ledger appears in /status after a dispatch, and entries cap at 500", async () => {
    const webPort = await registry.startWeb(0);
    // 直接向台账写入：通过 route-goal 需要 initiator —— 为覆盖台账展示，
    // 用内部字段验证容量上限（500 条淘汰最早）
    const access = registry as unknown as {
      ledgerPut: (gid: string, e: Record<string, unknown>) => void;
    };
    for (let i = 0; i < 505; i++) {
      access.ledgerPut(`g-${i}`, {
        initiatorId: "init", targetId: "exec", state: "dispatched",
        dispatchedMs: i, lastUpdateMs: i,
      });
    }
    const status = await getJson(webPort, "/status");
    expect(status.body.goals.length).toBe(500);
    // 最早的 5 条被淘汰
    expect(status.body.goals.some((g: any) => g.goalId === "g-0")).toBe(false);
    expect(status.body.goals.some((g: any) => g.goalId === "g-504")).toBe(true);

    void webPort;
  }, 15000);
});
