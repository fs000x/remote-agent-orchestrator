/**
 * RegistryClient link liveness (v1.1.9).
 *
 * The client used to open a link and never look at it again: a registry that
 * vanished without a FIN (power loss, NAT timeout) left the process believing
 * it was connected, and every dispatch failed with RPC_TIMEOUT. Now the link
 * is pinged right after register and then on an interval; a link without a
 * pong is dropped and redialed. A quiet link that answers is never closed —
 * this is liveness, not an idle timeout (AGENTS.md §4.4).
 *
 * Runs against a fake registry (plain TCP) so each behaviour can be forced.
 */
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryClient } from "../src/registry/client.js";

interface Peer {
  sock: Socket;
  frames: Array<Record<string, unknown>>;
  closed: boolean;
}

/** minimal registry: answers `register`, answers `ping` only while told to */
function fakeRegistry(answer: { now: boolean }): {
  peers: Peer[];
  start: () => Promise<number>;
  stop: () => Promise<void>;
} {
  const peers: Peer[] = [];
  const server = createServer((sock) => {
    const peer: Peer = { sock, frames: [], closed: false };
    peers.push(peer);
    sock.on("error", () => { /* dropped by the client */ });
    sock.on("close", () => { peer.closed = true; });
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(raw.trim()); } catch { return; }
      peer.frames.push(m);
      if (m.cmd === "register") {
        sock.write(JSON.stringify({
          type: "registered", nodeId: m.nodeId, roles: m.roles ?? ["execute"],
        }) + "\n");
      } else if (m.cmd === "ping" && answer.now) {
        sock.write(JSON.stringify({ type: "pong", ts: Date.now() }) + "\n");
      }
    });
  });
  return {
    peers,
    start: () => new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve((server.address() as { port: number }).port);
      });
    }),
    stop: () => new Promise<void>((resolve) => {
      for (const p of peers) p.sock.destroy();
      server.close(() => resolve());
    }),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(10);
  expect(pred(), what).toBe(true);
}

let reg: ReturnType<typeof fakeRegistry>;
let port: number;
const clients: RegistryClient[] = [];
/** the fake registry's willingness to answer pings */
const answer = { now: false };

function regAnswer(now: boolean): void {
  answer.now = now;
}

beforeEach(async () => {
  answer.now = false;
  reg = fakeRegistry(answer);
  port = await reg.start();
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
  await reg.stop();
});

function mkClient(opts: { heartbeatMs: number; pongTimeoutMs: number }): RegistryClient {
  const client = new RegistryClient({
    endpoint: `127.0.0.1:${port}`, nodeId: "n1", token: "t", ...opts,
  });
  clients.push(client);
  client.start();
  return client;
}

const pings = (peer: Peer): number =>
  peer.frames.filter((f) => f.cmd === "ping").length;

describe("RegistryClient heartbeat", () => {
  it("pings right after register; linkAlive() turns true only once the registry answers", async () => {
    const client = mkClient({ heartbeatMs: 50, pongTimeoutMs: 60_000 });
    await waitUntil(() => reg.peers[0] !== undefined && pings(reg.peers[0]) >= 1,
      3000, "first ping sent immediately after register");
    const first = reg.peers[0]!;
    expect(first.frames[0]).toMatchObject({ cmd: "register" });
    await sleep(150);
    // the registry has not answered: registered, but not known to be live
    expect(client.linkAlive()).toBe(false);

    // it answers (v1.1.9 registries count this as the link confirmation)
    regAnswer(true);
    await waitUntil(() => client.linkAlive(), 2000, "alive after the first pong");
    expect(reg.peers).toHaveLength(1);
  }, 10000);

  it("a quiet link that answers pings is never dropped", async () => {
    regAnswer(true);
    const client = mkClient({ heartbeatMs: 40, pongTimeoutMs: 400 });
    await waitUntil(() => client.linkAlive(), 3000, "link up");
    await sleep(1200); // three times the pong timeout, no traffic but pings
    expect(reg.peers).toHaveLength(1);
    expect(reg.peers[0]!.closed).toBe(false);
    expect(client.linkAlive()).toBe(true);
    // pinged on the interval, not just once
    expect(pings(reg.peers[0]!)).toBeGreaterThanOrEqual(15);
    expect(pings(reg.peers[0]!)).toBeLessThanOrEqual(40);
  }, 10000);

  it("a link with no pong for pongTimeoutMs is dropped and redialed", async () => {
    const client = mkClient({ heartbeatMs: 30, pongTimeoutMs: 150 });
    await waitUntil(() => reg.peers[0] !== undefined && pings(reg.peers[0]) >= 1,
      3000, "first link up");
    const first = reg.peers[0]!;

    // the registry goes silent with the socket still open (no FIN)
    await waitUntil(() => reg.peers.length >= 2, 3000, "redialed");
    expect(first.closed).toBe(true);
    expect(client.linkAlive()).toBe(false); // the new link is not confirmed yet
    await waitUntil(() => pings(reg.peers[1]!) >= 1, 2000, "new link pinged at once");

    // the registry recovers: the redialed link comes alive on its own
    regAnswer(true);
    await waitUntil(() => client.linkAlive(), 2000, "alive again");
    expect(reg.peers).toHaveLength(2);
  }, 10000);

  it("stop() ends the heartbeat: no further redials", async () => {
    const client = mkClient({ heartbeatMs: 20, pongTimeoutMs: 60 });
    await waitUntil(() => reg.peers.length >= 2, 3000, "redialing while running");
    client.stop();
    const n = reg.peers.length;
    await sleep(400);
    expect(reg.peers).toHaveLength(n);
    expect(client.linkAlive()).toBe(false);
  }, 10000);
});
