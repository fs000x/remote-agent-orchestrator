/**
 * P4-c: device pairing v1 — admin mints a one-time code, the device proves
 * possession (presents its locally-generated noise public key), the key is
 * enrolled, and a subsequent Noise_IK register with that exact key succeeds
 * while a different key fails closed. Codes are one-time and expire.
 *
 * v1.1.9: admin one-shots (pair-create / node-revoke / node-restore) need the
 * admin token from a loopback peer — the enrollment token every node holds is
 * no longer accepted — and a revoked identity cannot register.
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { mkdtemp, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer, isLoopbackAddress } from "../src/registry/server.js";
import {
  initiatorHandshake, noiseSplit, x25519Generate,
} from "../src/runtime/noise.mjs";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-pair-"));
  process.env.RAO_STATE_DIR = dir;
});

afterEach(async () => {
  delete process.env.RAO_STATE_DIR;
  await rm(dir, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 100,
  });
});

function dialLine(port: number, msg: Record<string, unknown>): Promise<any> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      const t = raw.trim();
      if (!t) return;
      try { resolve(JSON.parse(t)); } catch { /* skip */ }
    });
    sock.on("error", () => { /* unresolved: caller sees a timeout */ });
    sock.on("connect", () => {
      sock.write(JSON.stringify(msg) + "\n");
    });
    setTimeout(() => resolve(null), 4000);
  });
}

/** a node's Noise_IK link: registers, then exposes encrypted send */
function noiseNode(
  port: number,
  nodeId: string,
  token: string,
  keypair: { priv: Buffer; pub: Buffer },
  masterPub: Buffer,
) {
  const init = initiatorHandshake(
    keypair, masterPub, `rao-node-link|v1|${nodeId}`, Buffer.from("{}"),
  );
  const sock: Socket = connect({ host: "127.0.0.1", port });
  const state = {
    session: null as ReturnType<typeof noiseSplit> | null,
    lines: [] as any[],
    closed: false,
  };
  sock.on("error", () => { /* revoked links are closed by the server */ });
  sock.on("close", () => { state.closed = true; });
  const rl = createInterface({ input: sock, terminal: false });
  rl.on("error", () => {});
  const registered = new Promise<any>((resolve) => {
    rl.on("line", (raw) => {
      let m: any;
      try { m = JSON.parse(raw.trim()); } catch { return; }
      if (state.session) {
        try {
          state.lines.push(JSON.parse(state.session.recv(m).toString("utf8")));
        } catch { /* dropped frame */ }
        return;
      }
      resolve(m); // the handshake reply: {type:"registered"} or {type:"error"}
      if (m.type === "registered" && m.e) state.session = init.finish(m).session;
    });
  });
  sock.on("connect", () => {
    sock.write(JSON.stringify({
      cmd: "register", nodeId, token, sec: "noise-ik-v1", ...init.frame,
    }) + "\n");
  });
  return {
    registered,
    lines: state.lines,
    sock,
    get closed(): boolean { return state.closed; },
    send: (obj: Record<string, unknown>): void => {
      sock.write(JSON.stringify(state.session!.send(obj)) + "\n");
    },
    destroy: () => sock.destroy(),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(25);
  expect(pred(), what).toBe(true);
}

async function enroll(
  port: number, master: RegistryServer, nodeId: string, roles?: string[],
): Promise<{ priv: Buffer; pub: Buffer }> {
  const pc = await dialLine(port, {
    cmd: "pair-create", adminToken: master.adminToken, nodeId, ...(roles ? { roles } : {}),
  });
  expect(pc?.type).toBe("pair-code");
  const key = x25519Generate();
  const paired = await dialLine(port, {
    cmd: "pair", code: pc.code, nodeId, noisePub: key.pub.toString("base64"),
  });
  expect(paired?.type).toBe("paired");
  return key;
}

describe("pairing v1", () => {
  it("pair-create (admin) → device pair → enrolled key registers via Noise_IK", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);

    // 1. admin mints the one-time code (loopback + the admin token)
    const pc = await dialLine(port, {
      cmd: "pair-create", adminToken: master.adminToken, nodeId: "node-9",
    });
    expect(pc.type).toBe("pair-code");
    expect(pc.code).toMatch(/^\d{6}$/);

    // 2. device generates its key locally and pairs with the code
    const deviceKey = x25519Generate();
    const paired = await dialLine(port, {
      cmd: "pair", code: pc.code, nodeId: "node-9",
      noisePub: deviceKey.pub.toString("base64"),
    });
    expect(paired.type).toBe("paired");
    expect(paired.masterNoisePub).toBe(masterStatic.pub.toString("base64"));
    expect(paired.enrollmentToken).toBe(master.enrollmentToken);
    // the enrollment persisted (nodes-noise.json)
    expect(existsSync(join(dir, "nodes-noise.json"))).toBe(true);
    const enrolled = JSON.parse(
      await readFile(join(dir, "nodes-noise.json"), "utf8")) as Record<string, unknown>;
    expect(enrolled["node-9"]).toMatchObject({
      pub: deviceKey.pub.toString("base64"),
      roles: ["execute"],
    });

    // 3. the SAME key registers via Noise_IK — accepted, but pending until the
    //    link carries an encrypted frame
    const node = noiseNode(
      port, "node-9", paired.enrollmentToken, deviceKey, masterStatic.pub);
    const regReply = await node.registered;
    expect(regReply.type).toBe("registered");
    expect(master.nodeAlive("node-9")).toBe(false);

    node.send({ cmd: "ping" });
    await waitUntil(() => node.lines.some((m: { type: string }) => m.type === "pong"),
      3000, "encrypted pong");
    expect(master.nodeAlive("node-9")).toBe(true);

    node.destroy();
    master.stop();
  }, 20000);

  it("pair codes are one-time and nodeId-bound", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    const pc = await dialLine(port, {
      cmd: "pair-create", adminToken: master.adminToken, nodeId: "node-A",
    });
    // wrong nodeId → rejected
    const wrongId = await dialLine(port, {
      cmd: "pair", code: pc.code, nodeId: "node-B",
      noisePub: x25519Generate().pub.toString("base64"),
    });
    expect(wrongId.type).toBe("error");
    // correct nodeId consumes the code
    const ok = await dialLine(port, {
      cmd: "pair", code: pc.code, nodeId: "node-A",
      noisePub: x25519Generate().pub.toString("base64"),
    });
    expect(ok.type).toBe("paired");
    // reuse → rejected (one-time)
    const reuse = await dialLine(port, {
      cmd: "pair", code: pc.code, nodeId: "node-A",
      noisePub: x25519Generate().pub.toString("base64"),
    });
    expect(reuse.type).toBe("error");
    // unknown code → rejected
    const unknown = await dialLine(port, {
      cmd: "pair", code: "000000", nodeId: "node-A",
      noisePub: x25519Generate().pub.toString("base64"),
    });
    expect(unknown.type).toBe("error");
    // bad admin token for pair-create → rejected
    const badAdmin = await dialLine(port, {
      cmd: "pair-create", adminToken: "WRONG", nodeId: "node-C",
    });
    expect(badAdmin.type).toBe("error");
    master.stop();
  }, 20000);

  it("the enrollment token (held by every node) is not an admin credential", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    // two files, two tokens
    expect(master.adminToken).not.toBe(master.enrollmentToken);
    expect(existsSync(join(dir, "admin-token"))).toBe(true);

    for (const cmd of ["pair-create", "node-revoke", "node-restore"]) {
      const reply = await dialLine(port, {
        cmd, adminToken: master.enrollmentToken, nodeId: "node-X",
      });
      expect(reply?.type, cmd).toBe("error");
      expect(reply.message, cmd).toContain("admin token mismatch");
    }
    // no token at all
    const bare = await dialLine(port, { cmd: "pair-create", nodeId: "node-X" });
    expect(bare?.type).toBe("error");
    expect(master.isNodeRevoked("node-X")).toBe(false);
    master.stop();
  }, 20000);

  it("re-pairing after identity rotation updates the enrollment", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    const pc = await dialLine(port, {
      cmd: "pair-create", adminToken: master.adminToken, nodeId: "node-R",
    });
    const k1 = x25519Generate();
    const p1 = await dialLine(port, {
      cmd: "pair", code: pc.code, nodeId: "node-R",
      noisePub: k1.pub.toString("base64"),
    });
    expect(p1.type).toBe("paired");
    // a NEW pairing code for the same nodeId rotates the key
    const pc2 = await dialLine(port, {
      cmd: "pair-create", adminToken: master.adminToken, nodeId: "node-R",
    });
    const k2 = x25519Generate();
    const p2 = await dialLine(port, {
      cmd: "pair", code: pc2.code, nodeId: "node-R",
      noisePub: k2.pub.toString("base64"),
    });
    expect(p2.type).toBe("paired");
    // k1 must now FAIL the identity binding
    const stale = noiseNode(port, "node-R", master.enrollmentToken, k1, masterStatic.pub);
    const staleReply = await stale.registered;
    expect(staleReply.type).toBe("error"); // stale key rejected
    stale.destroy();
    // k2 succeeds
    const fresh = noiseNode(port, "node-R", master.enrollmentToken, k2, masterStatic.pub);
    expect((await fresh.registered).type).toBe("registered");
    fresh.destroy();
    master.stop();
  }, 20000);
});

describe("admin one-shots are loopback-only", () => {
  it("isLoopbackAddress", () => {
    for (const a of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
      expect(isLoopbackAddress(a), a).toBe(true);
    }
    for (const a of ["10.0.0.5", "::ffff:10.0.0.5", "192.168.1.2", "0.0.0.0", "", undefined]) {
      expect(isLoopbackAddress(a), String(a)).toBe(false);
    }
  });
});

describe("node revocation (denylist)", () => {
  it("a revoked identity cannot register (NODE_REVOKED) until restored or re-paired", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    const key = await enroll(port, master, "node-V", ["execute", "initiate"]);

    // unknown node → nothing to revoke
    const ghost = await dialLine(port, {
      cmd: "node-revoke", adminToken: master.adminToken, nodeId: "ghost",
    });
    expect(ghost?.type).toBe("error");

    const revoked = await dialLine(port, {
      cmd: "node-revoke", adminToken: master.adminToken, nodeId: "node-V",
    });
    expect(revoked).toMatchObject({ type: "revoked", nodeId: "node-V" });
    expect(master.isNodeRevoked("node-V")).toBe(true);
    // persisted with the enrollment
    const onDisk = JSON.parse(
      await readFile(join(dir, "nodes-noise.json"), "utf8")) as Record<string, unknown>;
    expect(onDisk["node-V"]).toMatchObject({ revoked: true });

    const blocked = noiseNode(port, "node-V", master.enrollmentToken, key, masterStatic.pub);
    expect(await blocked.registered).toMatchObject({
      type: "error", code: "NODE_REVOKED",
    });
    blocked.destroy();
    expect(master.nodeRoles("node-V")).toBeNull(); // never entered the directory

    // restore lets the SAME key back in
    const restored = await dialLine(port, {
      cmd: "node-restore", adminToken: master.adminToken, nodeId: "node-V",
    });
    expect(restored).toMatchObject({ type: "restored", nodeId: "node-V" });
    expect(master.isNodeRevoked("node-V")).toBe(false);
    const back = noiseNode(port, "node-V", master.enrollmentToken, key, masterStatic.pub);
    expect((await back.registered).type).toBe("registered");
    back.destroy();

    // revocation survives a registry restart (it is part of the enrollment file)
    await dialLine(port, { cmd: "node-revoke", adminToken: master.adminToken, nodeId: "node-V" });
    master.stop();
    const reborn = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port2 = await reborn.start(0);
    expect(reborn.isNodeRevoked("node-V")).toBe(true);
    const stillBlocked = noiseNode(port2, "node-V", reborn.enrollmentToken, key, masterStatic.pub);
    expect(await stillBlocked.registered).toMatchObject({ code: "NODE_REVOKED" });
    stillBlocked.destroy();
    reborn.stop();
  }, 20000);

  it("revoking a live node closes its link at once", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    const key = await enroll(port, master, "node-L");
    const node = noiseNode(port, "node-L", master.enrollmentToken, key, masterStatic.pub);
    expect((await node.registered).type).toBe("registered");
    node.send({ cmd: "ping" });
    await waitUntil(() => node.lines.some((m: { type: string }) => m.type === "pong"),
      3000, "node online");
    expect(master.nodeAlive("node-L")).toBe(true);

    const revoked = await dialLine(port, {
      cmd: "node-revoke", adminToken: master.adminToken, nodeId: "node-L",
    });
    expect(revoked?.type).toBe("revoked");
    expect(master.nodeAlive("node-L")).toBe(false);
    await waitUntil(() => node.closed, 3000, "revoked link closed");
    // listed as offline, record kept
    expect(master.directory().find((n) => n.nodeId === "node-L")?.online).toBe(false);

    // redial is refused
    const again = noiseNode(port, "node-L", master.enrollmentToken, key, masterStatic.pub);
    expect(await again.registered).toMatchObject({ code: "NODE_REVOKED" });
    again.destroy();
    master.stop();
  }, 20000);

  it("a fresh pairing code is the way back for a revoked identity", async () => {
    const masterStatic = x25519Generate();
    const master = new RegistryServer({ port: 0, noiseStatic: masterStatic });
    const port = await master.start(0);
    const oldKey = await enroll(port, master, "node-W");
    await dialLine(port, { cmd: "node-revoke", adminToken: master.adminToken, nodeId: "node-W" });

    // re-pair with a NEW key clears the denylist entry
    const newKey = await enroll(port, master, "node-W");
    expect(master.isNodeRevoked("node-W")).toBe(false);
    const node = noiseNode(port, "node-W", master.enrollmentToken, newKey, masterStatic.pub);
    expect((await node.registered).type).toBe("registered");
    node.destroy();
    // ...and the old key is no longer the identity
    const stale = noiseNode(port, "node-W", master.enrollmentToken, oldKey, masterStatic.pub);
    expect((await stale.registered).type).toBe("error");
    stale.destroy();
    master.stop();
    await sleep(50);
  }, 20000);
});
