/**
 * Noise_IK link security tests (against RegistryServer):
 * paired secure register + server-authoritative roles, unenrolled/impostor/
 * replay/tamper all fail-closed. Routing E2E lives in registry.test.ts.
 *
 * v1.1.9: registration alone does not make a link live — the node must send a
 * valid encrypted frame first — so a replayed handshake can never take over an
 * online node's link.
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(25);
  expect(pred(), what).toBe(true);
}

/** a socket that the server must have dropped by now */
async function closedWithin(closed: Promise<void>, ms: number, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    closed,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${what}: not closed within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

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
    sock.on("error", () => { /* unresolved: caller sees a timeout */ });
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
    sock.on("error", () => { /* unresolved: caller sees a timeout */ });
    sock.on("connect", () => {
      sock.write(JSON.stringify({
        cmd: "pair", code, nodeId, noisePub: pub,
      }) + "\n");
    });
    setTimeout(() => resolve(null), 3000);
  });
}

/** device: secure register (noise-ik-v1). The handshake reply is `handshake`;
 *  the link then sends an encrypted ping (what a v1.1.9 node does), and
 *  `confirmed` settles with the server's answer. */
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
  let closed = false;
  let doneHandshake: ((ok: boolean) => void) | null = null;
  let doneConfirm: ((ok: boolean) => void) | null = null;
  const handshake = new Promise<boolean>((resolve) => { doneHandshake = resolve; });
  const confirmed = new Promise<boolean>((resolve) => { doneConfirm = resolve; });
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
        doneHandshake?.(true);
        // first data frame: this is what turns the registered connection
        // into the node's live link on the server
        sock.write(JSON.stringify(session.send({ cmd: "ping" })) + "\n");
      } catch {
        doneHandshake?.(false);
        doneConfirm?.(false);
      }
      return;
    }
    if (session) {
      try {
        const msg = JSON.parse(session.recv(m).toString("utf8"));
        lines.push(msg);
        if (msg.type === "pong") {
          doneConfirm?.(true);
          doneConfirm = null;
        }
      } catch {
        doneConfirm?.(false);
        doneConfirm = null;
      }
      return;
    }
    if (m.type === "error" && doneHandshake) {
      const d = doneHandshake;
      doneHandshake = null;
      d(false);
      doneConfirm?.(false);
      doneConfirm = null;
    }
    lines.push(m);
  });
  sock.on("error", () => { /* the server drops dead links */ });
  sock.on("close", () => { closed = true; });
  const raw = (obj: unknown) => sock.write(JSON.stringify(obj) + "\n");
  const registerLine = JSON.stringify({
    cmd: "register", nodeId, token, roles: ["execute"], sec: "noise-ik-v1",
    ...init.frame,
  });
  sock.write(registerLine + "\n");
  return {
    handshake, confirmed, lines, rawLines, raw, registerLine,
    get closed(): boolean { return closed; },
    destroy: () => sock.destroy(),
  };
}

describe("noise nonce continuity (issue report 4.1 check)", () => {
  it("handshake reply is plaintext and does NOT consume data-frame nonce 0", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.adminToken, "node-nonce", ["execute"]);
    await devicePair(port, pc.code, "node-nonce", deviceKey.pub.toString("base64"));

    const node = secureRegister(port, "node-nonce", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);

    // 注册应答必须是明文 {type:"registered", e, pl}，而不是 {t:"d", n, ct}
    const regRaw = node.rawLines.find((m) => m.type === "registered");
    expect(regRaw).toBeTruthy();
    expect(regRaw.e).toBeTruthy();
    expect(regRaw.t).toBeUndefined();

    // registry 发出的第一条业务帧（pong）必须是 n=0（未被应答消耗），且可被解密
    expect(await node.confirmed).toBe(true);
    const frames = node.rawLines.filter((m) => m.t === "d");
    expect(frames[0]?.n).toBe(0); // 若应答被 session.send 包装过，这里会是 1
    expect(server.nodeAlive("node-nonce")).toBe(true);

    // 下一条业务帧顺延为 n=1
    (server as unknown as {
      sendToNode: (id: string, obj: Record<string, unknown>) => void;
    }).sendToNode("node-nonce", { type: "probe-after-handshake" });
    await waitUntil(() => node.lines.some((m) => m.type === "probe-after-handshake"),
      5000, "probe decrypted");
    expect(node.rawLines.filter((m) => m.t === "d")[1]?.n).toBe(1);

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
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
    const paired = await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    expect(paired.type).toBe("paired");
    expect(paired.roles).toEqual(["execute"]);

    const node = secureRegister(port, "node-1", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);
    const reg = node.lines.find((m) => m.type === "registered");
    expect(reg?.roles).toEqual(["execute"]);
    // registered, not yet live
    expect(server.nodeAlive("node-1")).toBe(false);
    expect(await node.confirmed).toBe(true);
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
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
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
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    const init = initiatorHandshake(
      deviceKey, masterStatic.pub, "rao-node-link|v1|node-1", Buffer.from("{}"));
    const frame = {
      cmd: "register", nodeId: "node-1", token: server.enrollmentToken,
      roles: ["execute"], sec: "noise-ik-v1", ...init.frame,
    };
    // first connection consumes it
    const s1 = connect({ host: "127.0.0.1", port });
    s1.on("error", () => {});
    s1.write(JSON.stringify(frame) + "\n");
    await new Promise((r) => setTimeout(r, 200));
    s1.destroy();
    // replay → ephemeral reuse → rejected
    const reply = await new Promise<any>((resolve) => {
      const s2 = connect({ host: "127.0.0.1", port });
      const rl = createInterface({ input: s2, terminal: false });
      rl.on("error", () => {});
      s2.on("error", () => {});
      rl.on("line", (raw) => {
        try { resolve(JSON.parse(raw)); } catch { /* skip */ }
      });
      s2.write(JSON.stringify(frame) + "\n");
      setTimeout(() => resolve(null), 3000);
    });
    expect(reply?.type).toBe("error");
    server.stop();
  }, 15000);

  it("a replayed ik1 cannot displace the node's live link", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));

    const node = secureRegister(port, "node-1", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);
    expect(await node.confirmed).toBe(true);
    expect(server.nodeAlive("node-1")).toBe(true);

    // An attacker replays the captured register line. The ephemeral memory is
    // empty, as after a registry restart, so the handshake itself goes through.
    server.seenEphemerals.clear();
    const attacker = connect({ host: "127.0.0.1", port });
    const replies: any[] = [];
    attacker.on("error", () => { /* its own link is dropped */ });
    const attackerClosed = new Promise<void>((res) => attacker.on("close", () => res()));
    const rl = createInterface({ input: attacker, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      try { replies.push(JSON.parse(raw.trim())); } catch { /* skip */ }
    });
    attacker.write(node.registerLine + "\n");
    await waitUntil(() => replies.length > 0, 3000, "replayed handshake answered");
    expect(replies[0]?.type).toBe("registered");
    await sleep(200);

    // ...but the victim keeps its link: nothing has confirmed the replay
    expect(node.closed).toBe(false);
    expect(server.nodeAlive("node-1")).toBe(true);
    expect(server.directory().find((n) => n.nodeId === "node-1")?.online).toBe(true);
    (server as unknown as {
      sendToNode: (id: string, obj: Record<string, unknown>) => void;
    }).sendToNode("node-1", { type: "still-live" });
    await waitUntil(() => node.lines.some((m) => m.type === "still-live"),
      3000, "traffic still reaches the victim's link");

    // The attacker has no session key: its frame fails to decrypt and only its
    // own connection dies.
    attacker.write(JSON.stringify({
      t: "d", n: 0, ct: Buffer.alloc(40, 7).toString("base64"),
    }) + "\n");
    await closedWithin(attackerClosed, 3000, "attacker link dropped");
    await sleep(200);
    expect(node.closed).toBe(false);
    expect(server.nodeAlive("node-1")).toBe(true);

    node.destroy();
    server.stop();
  }, 20000);

  it("tampered data frame kills the link (fail-closed)", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    const node = secureRegister(port, "node-1", server.enrollmentToken, deviceKey, masterStatic.pub);
    expect(await node.handshake).toBe(true);
    expect(await node.confirmed).toBe(true);
    expect(server.nodeAlive("node-1")).toBe(true);
    // a corrupted data frame on the live encrypted link → the server drops it
    node.raw({ t: "d", n: 1, ct: Buffer.alloc(40, 1).toString("base64") });
    await waitUntil(() => node.closed, 3000, "tampered link closed");
    expect(server.nodeAlive("node-1")).toBe(false);
    node.destroy();
    server.stop();
  }, 15000);

  it("a tampered FIRST frame never makes the link live", async () => {
    const masterStatic = x25519Generate();
    const server = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await server.start(0);
    const deviceKey = x25519Generate();
    const pc = await pairCreate(port, server.adminToken, "node-1", ["execute"]);
    await devicePair(port, pc.code, "node-1", deviceKey.pub.toString("base64"));
    const init = initiatorHandshake(
      deviceKey, masterStatic.pub, "rao-node-link|v1|node-1", Buffer.from("{}"));
    const sock = connect({ host: "127.0.0.1", port });
    const sockClosed = new Promise<void>((res) => sock.on("close", () => res()));
    sock.on("error", () => {});
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    const reply = await new Promise<any>((resolve) => {
      rl.on("line", (raw) => {
        try { resolve(JSON.parse(raw.trim())); } catch { /* skip */ }
      });
      sock.write(JSON.stringify({
        cmd: "register", nodeId: "node-1", token: server.enrollmentToken,
        sec: "noise-ik-v1", ...init.frame,
      }) + "\n");
    });
    expect(reply.type).toBe("registered");
    expect(server.nodeAlive("node-1")).toBe(false); // pending
    sock.write(JSON.stringify({ t: "d", n: 0, ct: Buffer.alloc(40, 1).toString("base64") }) + "\n");
    await closedWithin(sockClosed, 3000, "link with a bad first frame closed");
    expect(server.nodeAlive("node-1")).toBe(false);
    expect(server.directory().find((n) => n.nodeId === "node-1")?.online).toBe(false);
    server.stop();
  }, 15000);
});
