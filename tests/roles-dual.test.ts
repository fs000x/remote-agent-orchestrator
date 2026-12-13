/**
 * P1 回归（issue v1.1.3 报告问题 1）：双角色节点注册。
 *
 * 背景：`node-key.json` 曾丢失 roles、daemon 注册时不发送 roles，服务端又
 * 用串联相等做强校验——导致任何非"默认单角色"的配对都必然握手失败并
 * 无限重试。修复后：服务端以配对登记为权威，claimed 仅作自报（偏差告警），
 * daemon/cmdPair 正确携带并落盘 roles。
 */
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer } from "../src/registry/server.js";
import { RegistryClient } from "../src/registry/client.js";
import { x25519Generate } from "../src/runtime/noise.mjs";

let dir: string;
let registry: RegistryServer;
let port: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-dual-"));
  process.env.RAO_STATE_DIR = dir;
  registry = new RegistryServer({ port: 0, noiseStatic: x25519Generate() });
  port = await registry.start(0);
});

afterEach(async () => {
  registry.stop();
  delete process.env.RAO_STATE_DIR;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function dial(msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("connect", () => sock.write(JSON.stringify(msg) + "\n"));
    setTimeout(() => resolve(null), 4000);
  });
}

async function pairNode(
  nodeId: string,
  roles: string[],
): Promise<{ keyPair: { priv: string; pub: string }; paired: any }> {
  // pair-create is an admin one-shot: the admin token, not the enrollment token
  const pc = await dial({
    cmd: "pair-create", adminToken: registry.adminToken, nodeId, roles,
  });
  expect(pc?.type).toBe("pair-code");
  const kp = x25519Generate();
  const keyPair = { priv: kp.priv.toString("base64"), pub: kp.pub.toString("base64") };
  const paired = await dial({
    cmd: "pair", code: pc.code, nodeId, noisePub: keyPair.pub,
  });
  expect(paired?.type).toBe("paired");
  return { keyPair, paired };
}

async function connectClient(
  nodeId: string,
  keyPair: { priv: string; pub: string },
  masterPub: string,
  roles?: string[],
): Promise<RegistryClient> {
  const client = new RegistryClient({
    endpoint: `127.0.0.1:${port}`,
    nodeId,
    token: registry.enrollmentToken,
    noiseKey: {
      priv: keyPair.priv,
      pub: keyPair.pub,
      masterPub,
      ...(roles ? { roles } : {}),
    },
  });
  client.start();
  const deadline = Date.now() + 8000;
  while (!client.linkAlive() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return client;
}

describe("dual-role nodes (execute + initiate)", () => {
  it("a node paired with both roles registers and gets both roles", async () => {
    const { keyPair, paired } = await pairNode("dual-1", ["execute", "initiate"]);
    const client = await connectClient(
      "dual-1", keyPair, paired.masterNoisePub, ["execute", "initiate"]);
    expect(client.linkAlive()).toBe(true);
    const info = registry.directory().find((n) => n.nodeId === "dual-1");
    expect(info?.roles).toEqual(["execute", "initiate"]);
    client.stop();
  }, 20000);

  it("legacy node-key without roles still registers (server authoritative)", async () => {
    // 配对授予双角色，但客户端没有 roles 元数据（旧版 node-key.json / 手写）
    const { keyPair, paired } = await pairNode("dual-legacy", ["execute", "initiate"]);
    const client = await connectClient("dual-legacy", keyPair, paired.masterNoisePub);
    expect(client.linkAlive()).toBe(true);
    const info = registry.directory().find((n) => n.nodeId === "dual-legacy");
    // 注册成功且角色来自配对登记，而非客户端默认值
    expect(info?.roles).toEqual(["execute", "initiate"]);
    client.stop();
  }, 20000);

  it("claimed roles drift is tolerated with a warning, enrollment wins", async () => {
    const { keyPair, paired } = await pairNode("dual-drift", ["execute", "initiate"]);
    // 客户端自报只 execute（元数据过时）
    const client = await connectClient(
      "dual-drift", keyPair, paired.masterNoisePub, ["execute"]);
    expect(client.linkAlive()).toBe(true);
    const info = registry.directory().find((n) => n.nodeId === "dual-drift");
    expect(info?.roles).toEqual(["execute", "initiate"]);
    client.stop();
  }, 20000);

  it("dual-role node can dispatch (initiate) and be a target (execute)", async () => {
    const { keyPair, paired } = await pairNode("dual-e2e", ["execute", "initiate"]);
    const client = await connectClient(
      "dual-e2e", keyPair, paired.masterNoisePub, ["execute", "initiate"]);
    expect(client.linkAlive()).toBe(true);
    // 它可以发起：route-goal 指向自己（自身也有 execute 位）
    const ch = client.openChannel("g-dual");
    const ack = await client.routeGoal(
      "dual-e2e",
      {
        protocol: "rao/1", goalId: "g-dual", deviceId: "dual-e2e",
        objective: "dual role", agent: "builtin",
        plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "true" }] },
      },
      "g-dual",
    );
    expect(ack.accepted).toBe(true); // 未被 ROLE_DENIED / TARGET_NOT_EXECUTOR 拒绝
    ch.close();
    client.stop();
  }, 20000);
});
