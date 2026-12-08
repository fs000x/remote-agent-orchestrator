/**
 * Noise_IK link security tests (against RegistryServer):
 * paired secure register + server-authoritative roles, unenrolled/impostor/
 * replay/tamper all fail-closed. Routing E2E lives in registry.test.ts.
 */
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer } from "../src/registry/server.js";
import {
  initiatorHandshake, noiseSplit, x25519Generate,
} from "../src/runtime/noise.mjs";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-noise-link-"));
  process.env.RAO_STATE_DIR = dir;
});

afterEach(async () => {
  delete process.env.RAO_STATE_DIR;
  await rm(dir, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 100,
  });
});

/** admin: mint a one-time code granting roles */
async function pairCreate(
  port: number, adminToken: string, nodeId: string, roles: string[],
): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("connect", () => {
      sock.write(JSON.stringify({
        cmd: "pair-create", adminToken, nodeId, roles,
      }) + "\n");
    });
    setTimeout(() => resolve(null), 3000);
  });
}

/** device: consume the code, presenting its locally-generated pub */
async function devicePair(
  port: number, code: string, nodeId: string, pub: string,
): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { resolve(JSON.parse(raw)); } catch { /* skip */ }
    });
    sock.on("connect", () => {
      sock.write(JSON.stringify({
        cmd: "pair", code, nodeId, noisePub: pub,
      }) + "\n");
    });
    setTimeout(() => resolve(null), 3000);
  });
}

/** device: secure register (noise-ik-v1); returns reply + frame senders */
function secureRegister(
  port: number,
  nodeId: string,
  token: string,
  keypair: { priv: Buffer; pub: Buffer },
  masterPub: Buffer,
) {
  const init = initiatorHandshake(
    keypair, masterPub, `rao-node-link|v1|${nodeId}`,
    Buffer.from(JSON.stringify({ user: "u" })),
  );
  const sock = connect({ host: "127.0.0.1", port });
  const lines: any[] = [];
  const rawLines: any[] = [];
  let session: ReturnType<typeof noiseSplit> | null = null;
  let done: ((ok: boolean) => void) | null = null;
  const handshake = new Promise<boolean>((resolve) => { done = resolve; });
  const rl = createInterface({ input: sock, terminal: false });
  rl.on("error", () => {});
  rl.on("line", (raw) => {
    const t = raw.trim();
    if (!t) return;
    let m: any;
    try { m = JSON.parse(t); } catch { return; }
    rawLines.push(m);
    if (!session && m.type === "registered" && m.e) {
      try {
        const res = init.finish(m);
        session = res.session;
        lines.push(m); // capture the registered reply (roles etc.)
        done?.(true);
      } catch {
        done?.(false);
      }
      return;
    }
    if (session) {
      try {
        lines.push(JSON.parse(session.recv(m).toString("utf8")));
      } catch { /* dropped */ }
      return;
    }
    if (m.type === "error" && done) {
      const d = done;
      done = null;
      d(false);
    }
    lines.push(m);
  });
  const raw = (obj: unknown) => sock.write(JSON.stringify(obj) + "\n");
  raw({
    cmd: "register", nodeId, token, roles: ["execute"], sec: "noise-ik-v1",
    ...init.frame,
  });
  return {
    handshake, lines, rawLines, raw, destroy: () => sock.destroy(),
  };
}

describe("noise nonce continuity (issue report 4.1 check)", () => {
  it("handshake reply is plaintext and does NOT consume data-frame nonce 0", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.enrollmentToken, "node-nonce", ["execute"]);
    await devicePair(port, pc.code, "node-nonce", deviceKey.pub.toString("base64"));

    const node = secureRegister(port, "node-nonce", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);

    // 注册应答必须是明文 {type:"registered", e, pl}，而不是 {t:"d", n, ct}
    const regRaw = node.rawLines.find((m) => m.type === "registered");
    expect(regRaw).toBeTruthy();
    expect(regRaw.e).toBeTruthy();
    expect(regRaw.t).toBeUndefined();

    // registry 发出的第一条业务帧必须是 n=0（未被应答消耗），且可被解密
    (server as unknown as {
      sendToNode: (id: string, obj: Record<string, unknown>) => void;
    }).sendToNode("node-nonce", { type: "probe-after-handshake" });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline &&
           !node.rawLines.some((m) => m.t === "d")) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const firstData = node.rawLines.find((m) => m.t === "d");
    expect(firstData).toBeTruthy();
    expect(firstData.n).toBe(0); // 若应答被 session.send 包装过，这里会是 1
    // 且 node 侧能成功解密（能出现在 lines 里）
    await new Promise((r) => setTimeout(r, 100));
    expect(node.lines.some((m) => m.type === "probe-after-handshake")).toBe(true);

    node.destroy();
    server.stop();
  }, 20000);
});

describe("Noise_IK link security (RegistryServer)", () => {
  it("paired node registers securely; roles are server-authoritative", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.enrollmentToken, "node-1", ["execute"]);
    const paired = await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    expect(paired.type).toBe("paired");
    expect(paired.roles).toEqual(["execute"]);

    const node = secureRegister(port, "node-1", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);
    const reg = node.lines.find((m) => m.type === "registered");
    expect(reg?.roles).toEqual(["execute"]);
    expect(server.nodeAlive("node-1")).toBe(true);
    expect(server.nodeRoles("node-1")).toEqual(["execute"]);
    node.destroy();
    server.stop();
  }, 15000);

  it("secure register without a paired identity fails closed", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const node = secureRegister(
      port, "node-1", server.enrollmentToken,
      x25519Generate(), masterStatic.pub);
    expect(await node.handshake).toBe(false);
    expect(server.nodeAlive("node-1")).toBe(false);
    node.destroy();
    server.stop();
  }, 15000);

  it("impostor static key (enrollment holds a different pub) fails closed", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const pc = await pairCreate(port, server.enrollmentToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", x25519Generate().pub.toString("base64"));
    const impostor = x25519Generate();
    const node = secureRegister(port, "node-1", server.enrollmentToken, impostor, masterStatic.pub);
    expect(await node.handshake).toBe(false);
    expect(server.nodeAlive("node-1")).toBe(false);
    node.destroy();
    server.stop();
  }, 15000);

  it("replaying a captured ik1 (same ephemeral) fails closed", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.enrollmentToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    const init = initiatorHandshake(
      deviceKey, masterStatic.pub, "rao-node-link|v1|node-1", Buffer.from("{}"));
    const frame = {
      cmd: "register", nodeId: "node-1", token: server.enrollmentToken,
      roles: ["execute"], sec: "noise-ik-v1", ...init.frame,
    };
    // first connection consumes it
    const s1 = connect({ host: "127.0.0.1", port });
    s1.write(JSON.stringify(frame) + "\n");
    await new Promise((r) => setTimeout(r, 200));
    s1.destroy();
    // replay → ephemeral reuse → rejected
    const reply = await new Promise<any>((resolve) => {
      const s2 = connect({ host: "127.0.0.1", port });
      const rl = createInterface({ input: s2, terminal: false });
      rl.on("error", () => {});
      rl.on("line", (raw) => {
        try { resolve(JSON.parse(raw)); } catch { /* skip */ }
      });
      s2.write(JSON.stringify(frame) + "\n");
      setTimeout(() => resolve(null), 3000);
    });
    expect(reply?.type).toBe("error");
    server.stop();
  }, 15000);

  it("tampered data frame kills the link (fail-closed)", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.enrollmentToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    const node = secureRegister(port, "node-1", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);
    // a corrupted data frame on the encrypted link → server drops it
    node.raw({ t: "d", n: 0, ct: Buffer.alloc(40, 1).toString("base64") });
    await new Promise((r) => setTimeout(r, 200));
    expect(server.nodeAlive("node-1")).toBe(false);
    node.destroy();
    server.stop();
  }, 15000);
});
