/**
 * v2 core foundations (DESIGN-V2 §8, §12): state layout, atomic writes, strict
 * JSON with a position in the error, redaction, `core/config.json`,
 * `core/credentials.json`, the core logger and the unified NodeLink.
 *
 * Every test runs in its own RAO_STATE_DIR (AGENTS.md §8).
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultConfig, defaultNodeId, loadConfig, parseConfig, saveConfig,
} from "../src/core/config.js";
import {
  loadCredentials, rotateCredential, saveCredentials, tokenEquals,
} from "../src/core/credentials.js";
import { FileError, Redactor, parseJsonStrict, renameWithRetries, writeFileAtomic } from "../src/core/jsonfile.js";
import { Logger } from "../src/core/log.js";
import { LinkState, NodeLink, RegistryNodeInfo } from "../src/core/nodelink.js";
import { stateDir, statePaths } from "../src/core/paths.js";

let root: string;
let paths: ReturnType<typeof statePaths>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-core-"));
  process.env.RAO_STATE_DIR = root;
  paths = statePaths();
});

afterEach(() => {
  delete process.env.RAO_STATE_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** every leaf key with its path, in file order */
function flat(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? flat(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`]);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(pred: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred() && Date.now() < deadline) await sleep(10);
  expect(pred(), what).toBe(true);
}

describe("state layout", () => {
  it("lives under RAO_STATE_DIR, else ~/.rao — one layout on every platform", () => {
    expect(paths.root).toBe(root);
    expect(paths.config).toBe(join(root, "core", "config.json"));
    expect(paths.credentials).toBe(join(root, "core", "credentials.json"));
    expect(paths.runtime).toBe(join(root, "core", "runtime.json"));
    expect(paths.log).toBe(join(root, "core.log"));
    expect(paths.ledger).toBe(join(root, "state", "ledger.json"));
    expect(paths.exec).toBe(join(root, "state", "exec"));
    delete process.env.RAO_STATE_DIR;
    expect(stateDir()).toMatch(/[\\/]\.rao$/);
  });
});

describe("jsonfile", () => {
  it("writeFileAtomic creates the directories, replaces content and leaves no tmp file", async () => {
    const file = join(root, "a", "b", "c.json");
    await writeFileAtomic(file, "one");
    await writeFileAtomic(file, "two");
    expect(readFileSync(file, "utf8")).toBe("two");
    expect(readdirSync(join(root, "a", "b"))).toEqual(["c.json"]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("a failed rename removes the tmp file and rethrows; nothing else is touched", async () => {
    const file = join(root, "file");
    await writeFileAtomic(file, "x");
    const target = join(root, "dir-with-content");
    await writeFileAtomic(join(target, "keep"), "k");
    // renaming a file onto a directory is not a transient error on any
    // platform (EPERM on Windows, EISDIR on Linux): no retry, just rethrow.
    // The retry itself is covered by tests/jsonfile-rename.test.ts.
    await expect(renameWithRetries(file, target)).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(join(target, "keep"), "utf8")).toBe("k");

    // what writeFileAtomic does when its rename fails for good
    await expect(writeFileAtomic(target, "nope")).rejects.toThrow();
    expect(readdirSync(root).sort()).toEqual(["dir-with-content", "file"]);
  });

  it("parseJsonStrict reports the line and column of a syntax error", () => {
    expect(parseJsonStrict('{"a": 1}', "p")).toEqual({ a: 1 });
    let err: unknown;
    try { parseJsonStrict('{\n  "a": 1,\n}', "p"); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(FileError);
    const fe = err as FileError;
    expect(fe.path).toBe("p");
    expect(fe.line).toBe(3);
    expect(fe.column).toBeGreaterThanOrEqual(1);
    expect(fe.message).toMatch(/^p: invalid JSON \(line 3, column \d+\)/);
  });

  it("Redactor masks bearer tokens, join bundles and registered secrets", () => {
    const r = new Redactor();
    r.addSecret("s3cr3t-token-value");
    r.addSecret("short"); // too short to be a secret worth masking
    const out = r.text("Bearer abc.DEF-123 rao-join://AbC_123- short s3cr3t-token-value");
    expect(out).toBe("Bearer *** rao-join://*** short ***");
    // a token inside a JSON string: the redacted text is still valid JSON
    const json = r.json({ authorization: "Bearer abc.DEF-123", tok: "xyz", note: "short" });
    expect(json).toEqual({ authorization: "Bearer ***", tok: "***", note: "short" });
    expect(r.text(JSON.stringify({ token: "s3cr3t-token-value" }))).not.toContain("s3cr3t");
  });
});

describe("core/config.json", () => {
  it("is created with every key at its default when absent", async () => {
    const cfg = await loadConfig();
    const raw = readFileSync(paths.config, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(flat(JSON.parse(raw))).toEqual(flat(defaultConfig() as unknown as Record<string, unknown>));
    expect(cfg).toEqual(defaultConfig());
    expect(cfg.node.name).toBe(defaultNodeId());
  });

  it("a missing key equals its default", () => {
    expect(parseConfig({})).toEqual(defaultConfig());
    const cfg = parseConfig({ node: { roles: ["execute"] } });
    expect(cfg.node.roles).toEqual(["execute"]);
    expect(cfg.node.name).toBe(defaultNodeId());
  });

  it("rejects an unknown key with its path (a typo is not silently ignored)", () => {
    const base = defaultConfig() as unknown as Record<string, unknown>;
    expect(() => parseConfig({ ...base, cor: {} })).toThrow(/invalid config — cor: unknown key/);
    expect(() => parseConfig({
      ...base,
      node: { ...(base.node as object), typo: true },
    })).toThrow(/invalid config — node\.typo: unknown key/);
    expect(() => parseConfig({
      ...base,
      executor: { ...(base.executor as object), typo: 1 },
    })).toThrow(/executor\.typo: unknown key/);
  });

  it("refuses an invalid value with the key path and the file name", async () => {
    mkdirSync(paths.coreDir, { recursive: true });
    const cfg = defaultConfig();
    cfg.core.localPort = 70000;
    writeFileSync(paths.config, JSON.stringify(cfg));
    await expect(loadConfig()).rejects.toThrow(/config\.json: invalid config — core\.localPort/);

    expect(() => parseConfig({
      ...cfg, core: { ...cfg.core, localPort: 8080 }, node: { name: "bad name!", roles: [] },
    })).toThrow(/node\.name: /);
    expect(() => parseConfig({
      ...cfg, node: { name: "n", roles: ["root"] },
    })).toThrow(/node\.roles/);
    expect(() => parseConfig({
      ...cfg, executor: { ...cfg.executor, initiators: "nobody" },
    })).toThrow(/executor\.initiators/);
  });

  it("a file that is not JSON stops the core with line and column, and is left alone", async () => {
    mkdirSync(paths.coreDir, { recursive: true });
    const broken = '{\n  "node": {\n    "name": "a",\n  }\n}';
    writeFileSync(paths.config, broken);
    const err = await loadConfig().catch((e: unknown) => e as FileError);
    expect(err).toBeInstanceOf(FileError);
    expect((err as FileError).line).toBe(4);
    expect((err as FileError).column).toBe(3);
    expect(String((err as FileError).message)).toMatch(/config\.json: invalid JSON \(line 4, column 3\)/);
    expect(readFileSync(paths.config, "utf8")).toBe(broken);
  });

  it("saveConfig → loadConfig is a round trip", async () => {
    const cfg = defaultConfig();
    cfg.node.name = "box-1";
    cfg.server.url = "10.0.0.5:9700";
    cfg.executor.workspace.allow = ["/srv/work"];
    cfg.core.localPort = 0;
    await saveConfig(cfg);
    expect(await loadConfig()).toEqual(cfg);
  });
});

describe("core/credentials.json", () => {
  it("creates two independent tokens on first load and keeps them afterwards", () => {
    const c1 = loadCredentials();
    expect(c1.apiToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c1.mcpToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c1.apiToken).not.toBe(c1.mcpToken);
    expect(loadCredentials()).toEqual(c1);
    if (process.platform !== "win32") {
      expect(statSync(paths.credentials).mode & 0o777).toBe(0o600);
    }
  });

  it("regenerates only a token that is missing", () => {
    const c1 = loadCredentials();
    const { mcpToken: _dropped, ...rest } = c1;
    writeFileSync(paths.credentials, JSON.stringify(rest));
    const c2 = loadCredentials();
    expect(c2.apiToken).toBe(c1.apiToken);
    expect(c2.mcpToken).not.toBe(c1.mcpToken);
    expect(c2.mcpToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("never replaces a file it cannot read (that would orphan every client)", () => {
    mkdirSync(paths.coreDir, { recursive: true });
    writeFileSync(paths.credentials, "{ not json");
    expect(() => loadCredentials()).toThrow(/unreadable credentials/);
    expect(readFileSync(paths.credentials, "utf8")).toBe("{ not json");
  });

  it("rotate replaces one token and leaves the other; comparison is by value", () => {
    const c1 = loadCredentials();
    const c2 = rotateCredential("mcpToken");
    expect(c2.mcpToken).not.toBe(c1.mcpToken);
    expect(c2.apiToken).toBe(c1.apiToken);
    expect(loadCredentials()).toEqual(c2);
    saveCredentials({ ...c2, priv: "p", pub: "u", nodeId: "n1", roles: ["execute"], serverPub: "s" });
    expect(loadCredentials().priv).toBe("p");

    expect(tokenEquals(c2.apiToken, c2.apiToken)).toBe(true);
    expect(tokenEquals(`${c2.apiToken}x`, c2.apiToken)).toBe(false);
    expect(tokenEquals("", c2.apiToken)).toBe(false);
    expect(tokenEquals(c2.apiToken, undefined)).toBe(false);
  });
});

describe("core logger", () => {
  it("writes one redacted line per event and keeps a tail for /api/logs", async () => {
    const file = join(root, "core.log");
    const logger = new Logger({ file, stderr: false });
    logger.addSecret("s3cr3t-token-value");
    logger.info("started", { port: 9730 });
    logger.warn("link rao-join://AbC_123- s3cr3t-token-value Bearer abc.def");
    await logger.flush();
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\S+ INFO  \[rao-core\] started \{"port":9730\}$/);
    expect(lines[1]).toMatch(/^\S+ WARN  \[rao-core\] link rao-join:\/\/\*\*\* \*\*\* Bearer \*\*\*$/);
    // the registered secret is masked in the tail too
    expect(logger.tailLines(1)[0]).not.toContain("s3cr3t");
    expect(logger.tailLines(50)).toHaveLength(2);
  });

  it("bounds a single line and rotates at 10 MB keeping 5 copies", async () => {
    const file = join(root, "core.log");
    const logger = new Logger({ file, stderr: false });
    logger.info("x".repeat(1_000_000));
    await logger.flush();
    const only = readFileSync(file, "utf8");
    expect(only).toContain("…[truncated]");
    expect(Buffer.byteLength(only)).toBeLessThan(66_000);
    for (let i = 0; i < 170; i++) logger.info("y".repeat(65_000));
    await logger.flush();
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(statSync(file).size).toBeLessThan(10 * 1024 * 1024);
    expect(statSync(`${file}.1`).size).toBeGreaterThan(9 * 1024 * 1024);
  });
});

/* -- NodeLink ----------------------------------------------------------------- */

interface Peer {
  sock: Socket;
  frames: Array<Record<string, unknown>>;
  closed: boolean;
}

/** minimal registry: answers register/ping/list-nodes, or hangs up at once */
function fakeRegistry(mode: "answer" | "reject" = "answer"): {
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
    if (mode === "reject") { sock.destroy(); return; }
    const rl = createInterface({ input: sock, terminal: false });
    rl.on("error", () => {});
    rl.on("line", (raw) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(raw.trim()); } catch { return; }
      peer.frames.push(m);
      if (m.cmd === "register") {
        sock.write(`${JSON.stringify({
          type: "registered", nodeId: m.nodeId, roles: ["execute", "initiate"],
        })}\n`);
      } else if (m.cmd === "ping") {
        sock.write('{"type":"pong"}\n');
      } else if (m.cmd === "list-nodes") {
        sock.write(`${JSON.stringify({
          type: "node-list", routeAckId: m.routeAckId,
          nodes: [{ nodeId: "n1", roles: ["initiate"], online: true, peer: "127.0.0.1", capabilities: {} }],
        })}\n`);
      }
    });
  });
  return {
    peers,
    start: () => new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
    }),
    stop: () => new Promise<void>((resolve) => {
      for (const p of peers) p.sock.destroy();
      server.close(() => resolve());
    }),
  };
}

const clients: NodeLink[] = [];

/** created, not started: callers attach their listeners, then call start() */
function mkClient(port: number, opts: Partial<ConstructorParameters<typeof NodeLink>[0]> = {}): NodeLink {
  const client = new NodeLink({
    endpoint: `127.0.0.1:${port}`, nodeId: "n1", token: "t", heartbeatMs: 60_000, ...opts,
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.stop();
});

describe("NodeLink", () => {
  it("emits connecting → registered → live; the server's role record is authoritative", async () => {
    const reg = fakeRegistry();
    const port = await reg.start();
    try {
      const client = mkClient(port);
      const seen: LinkState[] = [];
      client.on("state", (s) => seen.push(s));
      client.start();
      await waitUntil(() => client.linkAlive(), 3000, "live");
      expect(seen).toEqual(["connecting", "registered", "live"]);
      // registered with the least privilege, then granted what the server holds
      expect(client.roles).toEqual(["execute", "initiate"]);
      expect(client.status()).toMatchObject({
        state: "live", nodeId: "n1", endpoint: `127.0.0.1:${port}`,
        connects: 1, consecutiveConnectFails: 0, lastError: "",
      });
      client.stop();
      expect(client.status().state).toBe("offline");
      expect(seen[seen.length - 1]).toBe("offline");
    } finally {
      await reg.stop();
    }
  });

  it("answers list-nodes and emits 'nodes' for every answer", async () => {
    const reg = fakeRegistry();
    const port = await reg.start();
    try {
      const client = mkClient(port);
      client.start();
      await waitUntil(() => client.linkAlive(), 3000, "live");
      const lists: RegistryNodeInfo[][] = [];
      client.on("nodes", (n) => lists.push(n));
      expect(await client.listNodes()).toMatchObject([{ nodeId: "n1", online: true }]);
      await waitUntil(() => lists.length === 1, 1000, "nodes event");
    } finally {
      await reg.stop();
    }
  });

  it("redials long before the frame counter can wrap (a reused nonce reuses a keystream)", async () => {
    const reg = fakeRegistry();
    const port = await reg.start();
    try {
      // register and the first ping are frames 1 and 2; frame 5 forces the redial
      const client = mkClient(port, { sendCounterMax: 5 });
      client.start();
      await waitUntil(() => client.linkAlive(), 3000, "live");
      expect(await client.listNodes()).toHaveLength(1);
      expect(await client.listNodes()).toHaveLength(1);
      await client.listNodes();
      await waitUntil(() => client.linkAlive() && client.status().connects === 2, 5000, "redialed");
      expect(reg.peers).toHaveLength(2);
      expect(reg.peers[0]!.closed).toBe(true);
      expect(client.status().lastError).toBe("");
      expect(await client.listNodes()).toHaveLength(1);
    } finally {
      await reg.stop();
    }
  }, 15000);

  it("calls onUnreachable once per selfHealFails consecutive failed connects", async () => {
    const reg = fakeRegistry("reject");
    const port = await reg.start();
    try {
      let probes = 0;
      const client = mkClient(port, { selfHealFails: 2, onUnreachable: async () => { probes++; } });
      client.start();
      await waitUntil(() => probes === 1, 4000, "probe after 2 failed connects");
      const first = client.status().consecutiveConnectFails;
      await sleep(1500);
      // 2 more failures are needed for the next probe (backoff 500 → 1000 → 2000 ms)
      expect(probes).toBe(1);
      expect(first).toBeLessThan(2);
      await waitUntil(() => probes === 2, 6000, "second probe");
      expect(client.status()).toMatchObject({ state: "connecting" });
      expect(client.status().lastError).not.toBe("");
    } finally {
      await reg.stop();
    }
  }, 20000);

  it("a link that was up and drops is an ordinary redial — no self-heal probe", async () => {
    const reg = fakeRegistry();
    const port = await reg.start();
    try {
      let probes = 0;
      const client = mkClient(port, { selfHealFails: 1, onUnreachable: async () => { probes++; } });
      client.start();
      await waitUntil(() => client.linkAlive(), 3000, "live");
      reg.peers[0]!.sock.destroy();
      await waitUntil(() => client.linkAlive() && client.status().connects === 2, 5000, "redialed");
      expect(reg.peers).toHaveLength(2);
      expect(probes).toBe(0);
    } finally {
      await reg.stop();
    }
  }, 15000);
});
