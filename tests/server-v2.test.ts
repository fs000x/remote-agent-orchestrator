/**
 * rao-link/2 and the rao server (DESIGN-V2 §6, §7, §14): bundles, the
 * Noise_IK v2 registration, confirm-then-replace, revocation, admin frames,
 * local-admin, routing and ledger rebuild, replay and audit.
 *
 * Everything runs over a real loopback TCP socket with a real RegistryServer.
 */
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode, LIMITS, LINK_VERSION, PROTOCOL_VERSION } from "../src/protocol.js";
import { RAO_VERSION } from "../src/version.js";
import {
  RegistryServer, serverPaths, tokenHashOf,
} from "../src/registry/server.js";
import { NodeLink } from "../src/core/nodelink.js";
import { fingerprintOf, parseJoinBundle, type JoinBundle } from "../src/core/join.js";
import { initiatorHandshake, x25519Generate } from "../src/runtime/noise.mjs";

let dir: string;
let server: RegistryServer;
let port: number;
const links: NodeLink[] = [];

interface Identity { priv: string; pub: string }
const newKey = (): Identity => {
  const kp = x25519Generate();
  return { priv: kp.priv.toString("base64"), pub: kp.pub.toString("base64") };
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(10);
  expect(pred(), what).toBe(true);
}

async function startServer(portOverride = 0): Promise<RegistryServer> {
  server = new RegistryServer({
    dataDir: dir, host: "127.0.0.1", port: portOverride,
    goalAcceptWaitMs: 200, confirmTimeoutMs: 400,
    pingMs: 60_000, pongTimeoutMs: 120_000,
  });
  port = await server.start();
  return server;
}

async function adminCall(op: string, params: Record<string, unknown> = {}, reqId = randomUUID()): Promise<any> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    const rl = createInterface({ input: sock, terminal: false });
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("admin call timeout")); }, 5000);
    rl.on("line", (raw) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
      if (msg.type === "admin-reply" && msg.adminReqId === reqId) {
        clearTimeout(timer);
        sock.destroy();
        resolve(msg);
      }
    });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ cmd: "local-admin", token: server.localAdminToken })}\n`);
      sock.write(`${JSON.stringify({ cmd: "admin", op, params, adminReqId: reqId })}\n`);
    });
  });
}

async function mintBundle(nodeId: string, roles: string[] = ["execute"], extra: Record<string, unknown> = {}): Promise<JoinBundle> {
  const r = await adminCall("bundles.create", { nodeId, roles, ...extra });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return parseJoinBundle(r.data.bundle);
}

function mkLink(bundle: JoinBundle, key: Identity, opts: Partial<ConstructorParameters<typeof NodeLink>[0]> = {}): NodeLink {
  const link = new NodeLink({
    endpoint: `127.0.0.1:${port}`,
    nodeId: bundle.nid,
    noiseKey: { ...key, serverPub: bundle.pub, roles: bundle.roles },
    enrollToken: bundle.tok || null,
    heartbeatMs: 50,
    pongTimeoutMs: 5000,
    backoffBaseMs: 20,
    backoffCapMs: 80,
    jitter: () => 0.5,
    ...opts,
  });
  links.push(link);
  return link;
}

async function waitLive(link: NodeLink, ms = 4000): Promise<void> {
  link.start();
  await waitFor(() => link.linkAlive(), ms, `link ${link.nodeId} live (${link.status().lastError})`);
}

/** a raw socket line reader: lines are queued, nextLine() awaits one */
function lineReader(sock: Socket): { nextLine: (ms?: number) => Promise<string> } {
  const lines: string[] = [];
  const waiters: Array<(l: string) => void> = [];
  let closed = false;
  createInterface({ input: sock, terminal: false }).on("line", (l) => {
    const w = waiters.shift();
    if (w) w(l); else lines.push(l);
  });
  sock.on("close", () => { closed = true; });
  return {
    nextLine: (ms = 4000) => {
      if (lines.length) return Promise.resolve(lines.shift()!);
      if (closed) return Promise.reject(new Error("socket closed"));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("line timeout")), ms);
        waiters.push((l) => { clearTimeout(timer); resolve(l); });
      });
    },
  };
}

function connectSock(): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => resolve(sock));
    sock.on("error", reject);
  });
}

function buildRegister(o: {
  nodeId: string; key: Identity; serverPub: string; enroll?: string;
  roles?: string[]; link?: number; sec?: string; prologue?: string; payload?: Record<string, unknown>;
}): { line: string; hs: ReturnType<typeof initiatorHandshake> } {
  const hs = initiatorHandshake(
    { priv: Buffer.from(o.key.priv, "base64"), pub: Buffer.from(o.key.pub, "base64") },
    Buffer.from(o.serverPub, "base64"),
    o.prologue ?? `rao-node-link|v2|${o.nodeId}`,
    Buffer.from(JSON.stringify({
      roles: o.roles ?? ["execute"], version: RAO_VERSION,
      ...(o.enroll ? { enroll: { token: o.enroll } } : {}), ...(o.payload ?? {}),
    })),
  );
  return {
    hs,
    line: JSON.stringify({
      cmd: "register", link: o.link ?? LINK_VERSION, nodeId: o.nodeId,
      sec: o.sec ?? "noise-ik-v2", e: hs.frame.e, s: hs.frame.s, pl: hs.frame.pl,
    }),
  };
}

/** one raw handshake; returns the first server line (registered or error) */
async function rawRegister(o: Parameters<typeof buildRegister>[0]): Promise<{ sock: Socket; reply: any; registerLine: string; hs: ReturnType<typeof initiatorHandshake> }> {
  const sock = await connectSock();
  const r = lineReader(sock);
  const { line, hs } = buildRegister(o);
  sock.write(`${line}\n`);
  let reply: any;
  try {
    reply = JSON.parse(await r.nextLine());
  } catch {
    reply = { type: "timeout" };
  }
  return { sock, reply, registerLine: line, hs };
}

/** a confirmed, encrypted raw node connection for admin frames (NodeLink
 *  does not surface admin replies) */
async function rawNoiseAdmin(bundle: JoinBundle, key: Identity): Promise<{
  call: (op: string, params?: Record<string, unknown>, reqId?: string) => Promise<any>;
  close: () => void;
}> {
  const sock = await connectSock();
  const r = lineReader(sock);
  const { line, hs } = buildRegister({ nodeId: bundle.nid, key, serverPub: bundle.pub, enroll: bundle.tok || undefined, roles: bundle.roles });
  sock.write(`${line}\n`);
  const reg = JSON.parse(await r.nextLine());
  if (reg.type !== "registered") throw new Error(`register failed: ${JSON.stringify(reg)}`);
  const res = hs.finish(reg) as { session: { send(o: unknown): any; recv(f: any): Buffer }; payload: Buffer };
  const session = res.session;
  const sessionId = (JSON.parse(res.payload.toString("utf8")) as { session: string }).session;
  sock.write(`${JSON.stringify(session.send({ cmd: "confirm", session: sessionId }))}\n`);
  const send = (obj: unknown): void => { sock.write(`${JSON.stringify(session.send(obj))}\n`); };
  const replies = new Map<string, (m: any) => void>();
  (async () => {
    for (;;) {
      let raw: string;
      try { raw = await r.nextLine(60_000); } catch { return; }
      let msg: any;
      try { msg = JSON.parse(session.recv(JSON.parse(raw)).toString("utf8")); } catch { continue; }
      if (msg.cmd === "ping") { send({ cmd: "pong", ts: Date.now() }); continue; }
      if (msg.type === "admin-reply") {
        const w = replies.get(msg.adminReqId);
        if (w) { replies.delete(msg.adminReqId); w(msg); }
      }
    }
  })();
  const call = (op: string, params: Record<string, unknown> = {}, reqId = randomUUID()): Promise<any> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { replies.delete(reqId); reject(new Error(`admin op ${op} timeout`)); }, 4000);
      replies.set(reqId, (m) => { clearTimeout(timer); resolve(m); });
      send({ cmd: "admin", op, params, adminReqId: reqId });
    });
  };
  return { call, close: () => sock.destroy() };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "rao-server-"));
  await startServer();
});

afterEach(async () => {
  for (const l of links.splice(0)) l.stop();
  server.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("bundles (§7)", () => {
  it("a minted bundle parses, binds the server fingerprint, enrolls the node once and never stores the token", async () => {
    const bundle = await mintBundle("exec-1", ["execute"]);
    expect(bundle).toMatchObject({ v: 2, srv: `127.0.0.1:${port}`, nid: "exec-1", roles: ["execute"] });
    expect(bundle.fp).toBe(server.fingerprint);
    expect(bundle.fp).toBe(fingerprintOf(bundle.pub));
    expect(bundle.fp).toBe(fingerprintOf(server.pubB64));
    const bundlesFile = readFileSync(serverPaths(dir).bundles, "utf8");
    expect(bundlesFile).not.toContain(bundle.tok);
    expect(bundlesFile).toContain(tokenHashOf(bundle.tok));

    const key = newKey();
    const enrolled = { calls: 0 };
    const link = mkLink(bundle, key, { onEnrolled: () => { enrolled.calls++; } });
    await waitLive(link);
    expect(enrolled.calls).toBe(1);
    expect(link.status()).toMatchObject({
      state: "live", connects: 1, revoked: false, conflict: false, serverVersion: RAO_VERSION,
    });
    const nodes = await adminCall("nodes.list");
    expect(nodes.data.nodes).toEqual([expect.objectContaining({
      nodeId: "exec-1", roles: ["execute"], online: true, revoked: false,
      remoteVersion: RAO_VERSION, pubFingerprint: fingerprintOf(key.pub),
    })]);

    // reconnecting with the same key needs no token: key possession is enough
    link.stop();
    const again = mkLink({ ...bundle, tok: "" }, key);
    await waitLive(again);
    expect(again.status().connects).toBe(1);

    // the same nodeId with another key is an identity conflict
    const intruder = await rawRegister({ nodeId: "exec-1", key: newKey(), serverPub: bundle.pub, enroll: bundle.tok });
    expect(intruder.reply).toMatchObject({ type: "error", code: ErrorCode.IdentityMismatch });
    intruder.sock.destroy();
  });

  it("rejects unknown, expired, already-used tokens and tokens bound to another nodeId", async () => {
    const key = newKey();
    const pub = server.pubB64;
    let raw = await rawRegister({ nodeId: "n1", key, serverPub: pub, enroll: "x".repeat(32) });
    expect(raw.reply).toMatchObject({ code: ErrorCode.JoinBundleInvalid });
    raw.sock.destroy();
    raw = await rawRegister({ nodeId: "n1", key, serverPub: pub });
    expect(raw.reply).toMatchObject({ code: ErrorCode.JoinBundleInvalid });
    raw.sock.destroy();

    // craft bundles.json: a used token with no node record, an expired token
    const usedTok = "u".repeat(32);
    const expiredTok = "e".repeat(32);
    const bundles = existsSync(serverPaths(dir).bundles)
      ? JSON.parse(readFileSync(serverPaths(dir).bundles, "utf8")) : {};
    bundles[randomUUID()] = {
      nodeId: "n-used", roles: ["execute"], tokenHash: tokenHashOf(usedTok),
      exp: Date.now() + 60_000, usedAt: Date.now() - 1000, createdAt: Date.now() - 2000,
    };
    bundles[randomUUID()] = {
      nodeId: "n-exp", roles: ["execute"], tokenHash: tokenHashOf(expiredTok),
      exp: Date.now() - 1, usedAt: null, createdAt: Date.now() - 2000,
    };
    writeFileSync(serverPaths(dir).bundles, JSON.stringify(bundles));
    server.stop();
    await startServer();

    raw = await rawRegister({ nodeId: "n-used", key, serverPub: pub, enroll: usedTok });
    expect(raw.reply).toMatchObject({ code: ErrorCode.JoinTokenUsed });
    raw.sock.destroy();
    raw = await rawRegister({ nodeId: "n-exp", key, serverPub: pub, enroll: expiredTok });
    expect(raw.reply).toMatchObject({ code: ErrorCode.JoinTokenExpired });
    raw.sock.destroy();
    // a valid token bound to another nodeId
    const other = await mintBundle("n-right", ["execute"]);
    raw = await rawRegister({ nodeId: "n-wrong", key, serverPub: pub, enroll: other.tok });
    expect(raw.reply).toMatchObject({ code: ErrorCode.JoinBundleInvalid });
    raw.sock.destroy();
  });

  it("a v1 node is refused with LINK_VERSION_UNSUPPORTED and audited", async () => {
    const sock = await connectSock();
    const r = lineReader(sock);
    sock.write(`${JSON.stringify({
      cmd: "register", nodeId: "old-node", token: "master-token", roles: ["execute"],
      sec: "noise-ik-v1", e: "AAAA", s: "BBBB", pl: "CCCC",
    })}\n`);
    const reply = JSON.parse(await r.nextLine());
    expect(reply).toMatchObject({ type: "error", code: ErrorCode.LinkVersionUnsupported });
    expect(reply.message).toMatch(/rao-link\/2 required/);
    sock.destroy();
    expect(server.audit.tail(20).some((e) =>
      e.event === "register_rejected" && e.nodeId === "old-node" && e.code === ErrorCode.LinkVersionUnsupported
      && e.peer === "127.0.0.1")).toBe(true);
  });

  it("a prologue that does not bind the nodeId, or the wrong server key, cannot complete the handshake", async () => {
    const bundle = await mintBundle("n-pro", ["execute"]);
    const key = newKey();
    const raw = await rawRegister({
      nodeId: "n-pro", key, serverPub: bundle.pub, enroll: bundle.tok,
      prologue: "rao-node-link|v2|someone-else",
    });
    expect(raw.reply).toMatchObject({ code: ErrorCode.FingerprintMismatch });
    raw.sock.destroy();

    const fakeServer = newKey();
    const bad = mkLink(bundle, key, { noiseKey: { ...key, serverPub: fakeServer.pub, roles: ["execute"] } });
    bad.start();
    await waitFor(() => /handshake failed|FINGERPRINT_MISMATCH|decryption failed/.test(bad.status().lastError), 3000, "client-side handshake failure");
    expect(bad.linkAlive()).toBe(false);
  });

  it("revoking closes the link at once, refuses reconnects, and a fresh bundle re-enrolls the same nodeId", async () => {
    const bundle = await mintBundle("n-rev", ["execute"]);
    const key = newKey();
    const link = mkLink(bundle, key);
    await waitLive(link);
    const rev = await adminCall("nodes.revoke", { nodeId: "n-rev" });
    expect(rev).toMatchObject({ ok: true, data: { nodeId: "n-rev", revoked: true } });
    await waitFor(() => link.status().revoked, 3000, "client told it was revoked");
    expect(link.status().lastError).toContain(ErrorCode.NodeRevoked);
    expect(link.status().state).toBe("offline");
    expect((await adminCall("nodes.list")).data.nodes[0]).toMatchObject({ revoked: true, online: false });
    expect(server.audit.tail(50).some((e) => e.event === "node_revoked" && e.nodeId === "n-rev")).toBe(true);
    // without a bundle a revoked node cannot come back
    const back = await rawRegister({ nodeId: "n-rev", key, serverPub: bundle.pub });
    expect(back.reply).toMatchObject({ code: ErrorCode.NodeRevoked });
    back.sock.destroy();
    // a fresh bundle re-enrolls it: new key, new roles, revoke cleared
    const fresh = await mintBundle("n-rev", ["execute", "initiate"]);
    const newIdentity = newKey();
    const rejoined = mkLink(fresh, newIdentity);
    await waitLive(rejoined);
    expect(rejoined.roles).toEqual(["execute", "initiate"]);
    expect((await adminCall("nodes.list")).data.nodes[0]).toMatchObject({
      nodeId: "n-rev", roles: ["execute", "initiate"], revoked: false, online: true,
      pubFingerprint: fingerprintOf(newIdentity.pub),
    });
  });
});

describe("confirm then replace (§6.2)", () => {
  it("a new confirmed connection replaces the old one; the old one is told and stays away for the backoff", async () => {
    const bundle = await mintBundle("n-two", ["execute"]);
    const key = newKey();
    const first = mkLink(bundle, key, { replacedBackoffMs: 300 });
    await waitLive(first);
    const states: string[] = [];
    first.on("state", (s) => states.push(s));
    const second = mkLink(bundle, key, { replacedBackoffMs: 300 });
    await waitLive(second);
    await waitFor(() => first.status().conflict, 2000, "first told replaced");
    expect(first.status().lastError).toContain(ErrorCode.ConnectionReplaced);
    expect(first.status().state).toBe("conflict");
    expect(states).toContain("conflict");
    await sleep(150); // inside the backoff: the second link is not kicked back
    expect(second.linkAlive()).toBe(true);
    expect(first.status().connects).toBe(1);
    // after the backoff the first may redial and take over again
    await waitFor(() => !first.status().conflict && first.linkAlive(), 3000, "first redials after backoff");
    await waitFor(() => second.status().conflict, 2000, "second now replaced");
  });

  it("a connection that completes the handshake but never confirms is dropped after 5 s (shortened here) and is never online", async () => {
    const bundle = await mintBundle("n-silent", ["execute"]);
    const raw = await rawRegister({ nodeId: "n-silent", key: newKey(), serverPub: bundle.pub, enroll: bundle.tok });
    expect(raw.reply.type).toBe("registered");
    const nodes = (await adminCall("nodes.list")).data.nodes;
    expect(nodes.find((n: { nodeId: string }) => n.nodeId === "n-silent")).toMatchObject({ online: false });
    const closed = new Promise<void>((resolve) => raw.sock.on("close", () => resolve()));
    await closed; // confirmTimeoutMs is 400 in this suite
    expect(server.audit.tail(20).some((e) => e.event === "confirm_timeout" && e.nodeId === "n-silent")).toBe(true);
  });

  it("replaying a captured register frame is refused and cannot disturb anything", async () => {
    const bundle = await mintBundle("n-replay", ["execute"]);
    const key = newKey();
    const raw = await rawRegister({ nodeId: "n-replay", key, serverPub: bundle.pub, enroll: bundle.tok });
    expect(raw.reply.type).toBe("registered");
    raw.sock.destroy();
    // the identical ik1 frame (same ephemeral) on a new connection:
    const sock2 = await connectSock();
    const r2 = lineReader(sock2);
    sock2.write(`${raw.registerLine}\n`);
    const replayReply = JSON.parse(await r2.nextLine());
    expect(replayReply).toMatchObject({ type: "error", code: ErrorCode.FingerprintMismatch });
    expect(String(replayReply.message)).toMatch(/replay/);
    sock2.destroy();
  });
});

describe("admin frames and local-admin (§6.5, §14.2)", () => {
  it("local-admin requires the loopback token; a valid one gets the overview", async () => {
    const bad = await new Promise<any>((resolve) => {
      const sock = connect(port, "127.0.0.1");
      lineReader(sock).nextLine().then((l) => { resolve(JSON.parse(l)); sock.destroy(); });
      sock.on("connect", () => sock.write(`${JSON.stringify({ cmd: "local-admin", token: "wrong" })}\n`));
    });
    expect(bad).toMatchObject({ type: "error", code: ErrorCode.RoleDenied });
    expect(server.audit.tail(20).some((e) => e.event === "local_admin_denied")).toBe(true);
    const ok = await adminCall("overview");
    expect(ok.data).toMatchObject({
      version: RAO_VERSION, linkVersion: LINK_VERSION, fingerprint: server.fingerprint,
      nodes: 0, online: 0,
    });
  });

  it("an admin-role node manages bundles and nodes; a non-admin node gets ROLE_DENIED and an audit entry", async () => {
    const adminBundle = await mintBundle("admin-1", ["admin"]);
    const admin = await rawNoiseAdmin(adminBundle, newKey());
    const list = await admin.call("nodes.list");
    expect(list.ok).toBe(true);
    expect(list.data.nodes.some((n: { nodeId: string }) => n.nodeId === "admin-1")).toBe(true);

    // bundles.create dedupes by adminReqId: a retry returns the same bundle
    const reqId = randomUUID();
    const b1 = await admin.call("bundles.create", { nodeId: "x1", roles: ["execute"] }, reqId);
    const b2 = await admin.call("bundles.create", { nodeId: "x1", roles: ["execute"] }, reqId);
    expect(b1.ok).toBe(true);
    expect(b2.data.bundle).toBe(b1.data.bundle);
    const listB = await admin.call("bundles.list");
    expect(listB.data.bundles.filter((b: { nodeId: string }) => b.nodeId === "x1")).toHaveLength(1);
    // the bundle is a real rao-join bundle
    expect(parseJoinBundle(b1.data.bundle).nid).toBe("x1");

    const rev = await admin.call("bundles.revoke", { bundleId: b1.data.bundleId });
    expect(rev).toMatchObject({ ok: true });
    expect((await admin.call("bundles.revoke", { bundleId: b1.data.bundleId })).ok).toBe(false);
    // invalid roles / nodeIds are refused
    expect((await admin.call("bundles.create", { nodeId: "bad name", roles: ["execute"] })).ok).toBe(false);
    expect((await admin.call("bundles.create", { nodeId: "x2", roles: ["root"] })).ok).toBe(false);
    const goals = await admin.call("goals.list");
    expect(goals).toMatchObject({ ok: true, data: { goals: [] } });
    const tail = await admin.call("audit.tail", { n: 100 });
    expect(tail.ok).toBe(true);
    expect(tail.data.lines.some((l: { event: string }) => l.event === "bundle_created")).toBe(true);
    expect((await admin.call("nope.op")).ok).toBe(false);

    // a node without the admin role is refused and audited
    const execBundle = await mintBundle("plain-exec", ["execute"]);
    const rawExec = await rawNoiseAdmin(execBundle, newKey());
    const denied = await rawExec.call("overview");
    expect(denied).toMatchObject({ ok: false, error: { code: ErrorCode.RoleDenied } });
    expect(server.audit.tail(50).some((e) => e.event === "admin_denied" && e.nodeId === "plain-exec")).toBe(true);
    admin.close();
    rawExec.close();
  });

  it("read-only admin ops are not audited; dashboard aggregates them; mutations still audit", async () => {
    const adminBundle = await mintBundle("admin-ro", ["admin"]);
    const admin = await rawNoiseAdmin(adminBundle, newKey());
    await admin.call("overview");
    await admin.call("nodes.list");
    await admin.call("bundles.list");
    await admin.call("goals.list");
    await admin.call("audit.tail", { n: 50 });
    const dash = await admin.call("dashboard", { n: 50 });
    expect(dash.ok).toBe(true);
    expect(dash.data).toMatchObject({
      overview: { fingerprint: server.fingerprint },
      nodes: expect.any(Array),
      bundles: expect.any(Array),
      goals: expect.any(Array),
      audit: expect.any(Array),
    });
    const readOps = new Set(["overview", "dashboard", "nodes.list", "bundles.list", "goals.list", "audit.tail"]);
    const tail = (await admin.call("audit.tail", { n: 200 })).data.lines as Array<Record<string, unknown>>;
    expect(tail.some((l) => l.event === "admin" && readOps.has(String(l.op)))).toBe(false);

    // mutations are still audited
    const created = await admin.call("bundles.create", { nodeId: "ro-mut", roles: ["execute"] });
    expect(created.ok).toBe(true);
    const tail2 = (await admin.call("audit.tail", { n: 200 })).data.lines as Array<Record<string, unknown>>;
    expect(tail2.some((l) => l.event === "admin" && l.op === "bundles.create" && l.nodeId === "admin-ro")).toBe(true);
    admin.close();
  });

  it("adminReqId dedupe entries expire and are pruned (not kept forever)", async () => {
    const adminBundle = await mintBundle("admin-exp", ["admin"]);
    const admin = await rawNoiseAdmin(adminBundle, newKey());
    // shorten the window for the test and start from an empty dedupe map
    (server as unknown as { adminDedupeTtlMs: number }).adminDedupeTtlMs = 40;
    (server as unknown as { adminReqDedupe: Map<string, unknown> }).adminReqDedupe.clear();
    const reqId = randomUUID();
    const b1 = await admin.call("bundles.create", { nodeId: "x-exp", roles: ["execute"] }, reqId);
    expect(b1.ok).toBe(true);
    await sleep(80);
    const b2 = await admin.call("bundles.create", { nodeId: "x-exp", roles: ["execute"] }, reqId);
    expect(b2.ok).toBe(true);
    expect(b2.data.bundle).not.toBe(b1.data.bundle);
    expect(b2.data.bundleId).not.toBe(b1.data.bundleId);
    const dedupe = (server as unknown as { adminReqDedupe: Map<string, unknown> }).adminReqDedupe;
    expect(dedupe.size).toBe(1); // the expired entry was dropped
    expect(dedupe.has(reqId)).toBe(true);
    admin.close();
  });
});

describe("routing and the goal ledger (§6.4)", () => {
  it("route-goal sets initiatorId/provenance/hopBudget, waits for goal_accepted, routes events back", async () => {
    const init = mkLink(await mintBundle("init-1", ["initiate"]), newKey());
    const received: Array<Record<string, unknown>> = [];
    const exec = mkLink(await mintBundle("exec-2", ["execute"]), newKey(), {
      executor: { handleFrame: (msg) => { received.push(msg); } },
    });
    await waitLive(init);
    await waitLive(exec);

    const ch = init.openChannel("g-route");
    const goal = {
      protocol: PROTOCOL_VERSION, goalId: "g-route", deviceId: "exec-2", objective: "x",
      plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi" }] },
    };
    const ackP = init.routeGoal("exec-2", goal, "g-route");
    await waitFor(() => received.length === 1, 3000, "executor got goal");
    expect(received[0]).toMatchObject({
      cmd: "goal",
      goal: { goalId: "g-route", initiatorId: "init-1", provenance: ["init-1"], hopBudget: 1 },
    });
    // only goal_accepted releases the route-ack
    await sleep(60);
    exec.sendFrame({ type: "goal_accepted", goalId: "g-route", initiatorId: "init-1" });
    const ack = await ackP;
    expect(ack).toMatchObject({ accepted: true, goalId: "g-route", target: "exec-2" });
    expect(ch.targetId).toBe("exec-2");

    const ev = { protocol: PROTOCOL_VERSION, kind: "progress", goalId: "g-route", ts: 1, data: { n: 1 } };
    exec.sendFrame({ type: "event", goalId: "g-route", event: ev, seq: 1 });
    const [got, idx] = await ch.waitEvent(0, 2000);
    expect(got).toEqual(ev);
    expect(idx).toBe(1);
    exec.sendFrame({ type: "goal_status", goalId: "g-route", status: "success", exit: 0 });
    await waitFor(() => ch.exit_code === 0, 2000, "goal_status reached the initiator");

    // steer goes to the target; the receipt comes back to the initiator
    const steerP = init.routeSteer("exec-2", "g-route", { type: "steer", message: "faster" });
    await waitFor(() => received.length === 2, 2000, "inject at the executor");
    const inject = received[1]!;
    expect(inject).toMatchObject({ cmd: "inject", goalId: "g-route", payload: { type: "steer", message: "faster" }, initiatorId: "init-1" });
    exec.sendFrame({ type: "receipt", goalId: "g-route", ack: inject.ack, queued: "delivered" });
    expect(await steerP).toBe(true);

    // cancel is a route-cancel that becomes an inject with type cancel
    const cancelP = init.routeCancel("exec-2", "g-route", "stop it");
    await waitFor(() => received.length === 3, 2000, "cancel at the executor");
    expect(received[2]).toMatchObject({ cmd: "inject", goalId: "g-route", payload: { type: "cancel", reason: "stop it" } });
    exec.sendFrame({ type: "receipt", goalId: "g-route", ack: received[2]!.ack, queued: "delivered" });
    expect(await cancelP).toBe(true);

    // status round trip
    const snapP = init.routeStatus("exec-2", "g-route", 1500);
    await waitFor(() => received.length === 4, 2000, "status at the executor");
    expect(received[3]).toMatchObject({ cmd: "status", goalId: "g-route", initiatorId: "init-1" });
    exec.sendFrame({ type: "goal_snapshot", goalId: "g-route", status: "success", exit: 0, events: [ev] });
    expect(await snapP).toMatchObject({ type: "goal_snapshot", status: "success" });
    const goals = await adminCall("goals.list");
    expect(goals.data.goals).toEqual([expect.objectContaining({
      goalId: "g-route", initiatorId: "init-1", targetId: "exec-2", state: "success",
    })]);
  });

  it("goal_rejected carries the executor's policy code, removes the ledger entry and is audited", async () => {
    const init = mkLink(await mintBundle("init-r", ["initiate"]), newKey());
    const exec = mkLink(await mintBundle("exec-r", ["execute"]), newKey(), {
      executor: {
        handleFrame: (msg) => {
          exec.sendFrame({
            type: "goal_rejected", goalId: (msg.goal as { goalId: string }).goalId,
            code: ErrorCode.WorkspaceDenied, reason: "workspace /x is not in the executor allow-list",
          });
        },
      },
    });
    await waitLive(init);
    await waitLive(exec);
    const ack = await init.routeGoal("exec-r", {
      protocol: PROTOCOL_VERSION, goalId: "g-rej", deviceId: "exec-r", objective: "x",
    }, "g-rej");
    expect(ack).toMatchObject({
      accepted: false, code: ErrorCode.WorkspaceDenied,
      reason: expect.stringContaining("not in the executor allow-list"),
    });
    expect((await adminCall("goals.list")).data.goals).toEqual([]);
    expect(server.audit.tail(20).some((e) => e.event === "goal_rejected" && e.goalId === "g-rej")).toBe(true);
  });

  it("enforces roles, ownership, goalId conflict and executor-only replies", async () => {
    const init1 = mkLink(await mintBundle("init-a", ["initiate"]), newKey());
    const init2 = mkLink(await mintBundle("init-b", ["initiate"]), newKey());
    const exec = mkLink(await mintBundle("exec-x", ["execute"]), newKey(), {
      executor: {
        handleFrame: (msg) => exec.sendFrame({
          type: "goal_accepted", goalId: (msg.goal as { goalId: string }).goalId,
        }),
      },
    });
    const execOnly = mkLink(await mintBundle("exec-only", ["execute"]), newKey());
    await Promise.all([waitLive(init1), waitLive(init2), waitLive(exec), waitLive(execOnly)]);

    // an execute-only node cannot dispatch
    const denied = await execOnly.routeGoal("exec-x", {
      protocol: PROTOCOL_VERSION, goalId: "g-role", deviceId: "exec-x", objective: "x",
    }, "g-role");
    expect(denied).toMatchObject({ accepted: false, code: ErrorCode.RoleDenied });
    expect(server.audit.tail(30).some((e) => e.event === "route_denied" && e.nodeId === "exec-only")).toBe(true);

    // unknown target; not an executor
    expect(await init1.routeGoal("ghost", { protocol: PROTOCOL_VERSION, goalId: "g1", objective: "x" }, "g1"))
      .toMatchObject({ accepted: false, code: ErrorCode.NodeOffline });
    expect(await init1.routeGoal("init-a", { protocol: PROTOCOL_VERSION, goalId: "g2", objective: "x" }, "g2"))
      .toMatchObject({ accepted: false, code: ErrorCode.TargetNotExecutor });

    // the same goalId from another initiator conflicts; another initiator cannot steer it
    const goal = { protocol: PROTOCOL_VERSION, goalId: "g-own", deviceId: "exec-x", objective: "x" };
    expect((await init1.routeGoal("exec-x", goal, "g-own")).accepted).toBe(true);
    expect(await init2.routeGoal("exec-x", goal, "g-own"))
      .toMatchObject({ accepted: false, code: ErrorCode.GoalConflict });
    expect(await init2.routeSteer("exec-x", "g-own", { type: "cancel" })).toBe(false);

    // only the goal's executor may send frames for it back
    const rogue = mkLink(await mintBundle("rogue", ["initiate"]), newKey());
    await waitLive(rogue);
    rogue.sendFrame({
      type: "event", goalId: "g-own", seq: 1,
      event: { protocol: PROTOCOL_VERSION, kind: "result", goalId: "g-own", ts: 1, data: { status: "success" } },
    });
    await sleep(80);
    expect(init1.openChannel("g-own").events).toHaveLength(0);
    expect(server.audit.tail(30).some((e) => e.event === "route_denied" && e.nodeId === "rogue")).toBe(true);

    // an offline target is refused (its node exists but has no confirmed link)
    const offlineBundle = await mintBundle("exec-off", ["execute"]);
    const offKey = newKey();
    const offLink = mkLink(offlineBundle, offKey);
    await waitLive(offLink);
    offLink.stop();
    await sleep(60);
    expect(await init1.routeGoal("exec-off", { protocol: PROTOCOL_VERSION, goalId: "g-off", objective: "x" }, "g-off"))
      .toMatchObject({ accepted: false, code: ErrorCode.NodeOffline });
  });

  it("list-nodes is role-gated: execute-only nodes get ROLE_DENIED; initiating/admin nodes see the directory", async () => {
    const execOnly = mkLink(await mintBundle("exec-list", ["execute"]), newKey());
    const admin = mkLink(await mintBundle("admin-list", ["admin"]), newKey());
    const init = mkLink(await mintBundle("init-list", ["initiate"]), newKey());
    await Promise.all([waitLive(execOnly), waitLive(admin), waitLive(init)]);
    // execute-only: no directory (hides nodeIds, peers, host/user/workspace caps)
    expect(await execOnly.listNodes(300)).toBeNull();
    expect(server.audit.tail(30).some((e) =>
      e.event === "route_denied" && e.nodeId === "exec-list" && e.cmd === "list-nodes")).toBe(true);
    const adminDir = await admin.listNodes(1000);
    expect(Array.isArray(adminDir)).toBe(true);
    expect(adminDir!.some((n) => n.nodeId === "exec-list")).toBe(true);
    const initDir = await init.listNodes(1000);
    expect(initDir!.some((n) => n.nodeId === "exec-list")).toBe(true);
  });

  it("an error frame from a node that is not the attach target cannot fail a pending attach", async () => {
    const init = mkLink(await mintBundle("init-atk", ["initiate"]), newKey());
    const received: Array<Record<string, unknown>> = [];
    const exec = mkLink(await mintBundle("exec-atk", ["execute"]), newKey(), {
      executor: { handleFrame: (msg) => { received.push(msg); } },
    });
    const rogue = mkLink(await mintBundle("rogue-atk", ["execute"]), newKey());
    await Promise.all([waitLive(init), waitLive(exec), waitLive(rogue)]);

    const ch = init.openChannel("g-atk");
    const attachP = init.routeAttach("exec-atk", "g-atk", 4000);
    await waitFor(() => received.length === 1, 3000, "attach at executor");
    rogue.sendFrame({ type: "error", goalId: "g-atk", message: "unknown goalId" });
    await sleep(80);
    // the target's real answer still lands: the rogue error did not clear pendingAttaches
    exec.sendFrame({ type: "attached", goalId: "g-atk", initiatorId: "init-atk", status: "running" });
    exec.sendFrame({
      type: "event", goalId: "g-atk", seq: 1,
      event: { protocol: PROTOCOL_VERSION, kind: "started", goalId: "g-atk", ts: 1, data: {} },
    });
    await expect(attachP).resolves.toBeUndefined();
    expect(ch.events).toHaveLength(1);
    expect(server.audit.tail(30).some((e) =>
      e.event === "route_denied" && e.nodeId === "rogue-atk" && /not the executor/.test(String(e.reason)))).toBe(true);
  });

  it("a node link drops an overlong server line instead of buffering it", async () => {
    const { createServer } = await import("node:net");
    const sockets = new Set<import("node:net").Socket>();
    const srv = createServer((sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
      sock.write("x".repeat(LIMITS.preAuthLineMax + 128)); // no newline, never ends
    });
    const portCap = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => {
      resolve((srv.address() as { port: number }).port);
    }));
    try {
      const key = newKey();
      const link = new NodeLink({
        endpoint: `127.0.0.1:${portCap}`, nodeId: "n-cap",
        noiseKey: { ...key, serverPub: newKey().pub, roles: ["execute"] },
        heartbeatMs: 1000, pongTimeoutMs: 5000, backoffBaseMs: 20, backoffCapMs: 40,
        jitter: () => 0.5,
      });
      links.push(link);
      link.start();
      await waitFor(() => /line too long/.test(link.status().lastError), 2000, "line cap failure");
      link.stop();
    } finally {
      for (const s of sockets) s.destroy();
      srv.close();
    }
  });

  it("rebuilds a lost ledger from attach: right initiator accepted, wrong one refused", async () => {
    const initBundle = await mintBundle("init-rb", ["initiate"]);
    const otherBundle = await mintBundle("init-other", ["initiate"]);
    const execBundle = await mintBundle("exec-rb", ["execute"]);
    const initKey = newKey();
    const execKey = newKey();
    let goalInitiator = "";
    const received: Array<Record<string, unknown>> = [];
    const execSink = {
      handleFrame: (msg: Record<string, unknown>) => {
        received.push(msg);
        if (msg.cmd === "goal") {
          goalInitiator = (msg.goal as { initiatorId: string }).initiatorId;
          exec?.sendFrame({
            type: "goal_accepted", goalId: (msg.goal as { goalId: string }).goalId, initiatorId: goalInitiator,
          });
        } else if (msg.cmd === "attach") {
          const gid = String(msg.goalId);
          exec?.sendFrame({ type: "attached", goalId: gid, initiatorId: goalInitiator, status: "running" });
          exec?.sendFrame({
            type: "event", goalId: gid, seq: 1,
            event: { protocol: PROTOCOL_VERSION, kind: "started", goalId: gid, ts: 1, data: {} },
          });
        }
      },
    };
    let exec: NodeLink | null = mkLink(execBundle, execKey, { executor: execSink });
    const init = mkLink(initBundle, initKey);
    await waitLive(init);
    await waitLive(exec);
    const ack = await init.routeGoal("exec-rb", {
      protocol: PROTOCOL_VERSION, goalId: "g-rb", deviceId: "exec-rb", objective: "x",
    }, "g-rb");
    expect(ack.accepted).toBe(true);

    // restart the server on the same port: nodes and bundles are files, the
    // ledger is memory and comes back empty
    const oldPort = port;
    init.stop();
    exec.stop();
    server.stop();
    await startServer(oldPort);

    // the nodes reconnect with the same identities (no bundle needed)
    const exec2 = mkLink(execBundle, execKey, { executor: execSink });
    exec = exec2;
    const init2 = mkLink(initBundle, initKey);
    await waitLive(exec2);
    await waitLive(init2);
    expect((await adminCall("goals.list")).data.goals).toEqual([]);

    // route-attach without a ledger entry: the server waits for attached and
    // rebuilds the entry from the executor's initiatorId
    const ch = init2.openChannel("g-rb");
    await init2.routeAttach("exec-rb", "g-rb");
    expect(received.some((m) => m.cmd === "attach" && m.goalId === "g-rb" && m.initiatorId === "init-rb")).toBe(true);
    expect(await ch.waitEvent(0, 2000)).toMatchObject([{ kind: "started" }, 1]);
    const goals = (await adminCall("goals.list")).data.goals;
    expect(goals).toEqual([expect.objectContaining({
      goalId: "g-rb", initiatorId: "init-rb", targetId: "exec-rb", state: "running",
    })]);

    // a second server restart, this time an attach from a node that is not
    // the goal's initiator: refused, and no ledger entry is created for it
    init2.stop();
    exec2.stop();
    server.stop();
    await startServer(oldPort);
    const exec3 = mkLink(execBundle, execKey, { executor: execSink });
    exec = exec3;
    const other = mkLink(otherBundle, newKey());
    await waitLive(exec3);
    await waitLive(other);
    const otherCh = other.openChannel("g-rb");
    await expect(other.routeAttach("exec-rb", "g-rb")).rejects.toMatchObject({
      code: ErrorCode.GoalConflict,
    });
    expect(otherCh.events).toHaveLength(0);
    expect((await adminCall("goals.list")).data.goals).toEqual([]);
    expect(server.audit.tail(30).some((e) => e.event === "route_denied" && /ledger rebuild/.test(String(e.reason)))).toBe(true);
  });
});
