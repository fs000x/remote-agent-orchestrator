/**
 * P1 回归（issue v1.1.3 报告问题 2）：`rao pair` CLI 在 ESM 下崩溃
 * （`require is not defined`），以及配对角色落盘。
 *
 * 之前的测试只覆盖协议层（直接发 pair-create），从未 spawn CLI，因此
 * 语法层面的环境不匹配完全不可见。本套用例：
 *   1) spawn `dist/cli.js pair` → 输出一次性配对码
 *   2) spawn `rda_daemon.mjs pair` → node-key.json 含 roles
 *   3) 静态门禁：ESM 源码不得出现裸 require(（createRequire 除外）
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryServer } from "../src/registry/server.js";
import { x25519Generate } from "../src/runtime/noise.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "dist", "cli.js");
const DAEMON = join(ROOT, "src", "runtime", "rda_daemon.mjs");

let dir: string;
let registry: RegistryServer;
let port: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-cli-pair-"));
  process.env.RAO_STATE_DIR = dir;
  registry = new RegistryServer({ port: 0, noiseStatic: x25519Generate() });
  port = await registry.start(0);
});

afterEach(async () => {
  registry.stop();
  delete process.env.RAO_STATE_DIR;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function run(
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => resolve({ code, out, err }));
    // 防御：CLI 挂死时 20s 后杀掉
    setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 20000);
  });
}

function adminDial(msg: Record<string, unknown>): Promise<any> {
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

describe("rao pair CLI (ESM regression)", () => {
  it("prints a one-time pairing code (no 'require is not defined')", async () => {
    if (!existsSync(CLI)) {
      throw new Error("dist/cli.js missing — run `npm run build` before npm test");
    }
    const r = await run(process.execPath, [
      CLI, "pair", "--node", "cli-node", "--roles", "execute",
      "--registry", `127.0.0.1:${port}`,
    ], { RAO_STATE_DIR: dir });
    expect(r.err).not.toContain("require is not defined");
    expect(r.out).toMatch(/配对码: \d{6}/);
    expect(r.code).toBe(0);
  }, 30000);

  it("pair needs the admin token (the enrollment token is not an admin credential)", async () => {
    if (!existsSync(CLI)) {
      throw new Error("dist/cli.js missing — run `npm run build` before npm test");
    }
    // a state dir that holds the enrollment token but no admin token
    const bare = join(dir, "no-admin");
    await mkdir(bare, { recursive: true });
    await writeFile(join(bare, "master-token"), registry.enrollmentToken + "\n");
    const r = await run(process.execPath, [
      CLI, "pair", "--node", "cli-node",
      "--registry", `127.0.0.1:${port}`,
    ], { RAO_STATE_DIR: bare });
    expect(r.code).toBe(1);
    expect(r.out).toContain("找不到管理令牌");
    expect(r.out).not.toMatch(/配对码: \d{6}/);
  }, 30000);

  it("pair refuses a registry that is not on this machine", async () => {
    if (!existsSync(CLI)) {
      throw new Error("dist/cli.js missing — run `npm run build` before npm test");
    }
    const r = await run(process.execPath, [
      CLI, "pair", "--node", "cli-node", "--registry", "10.0.0.5:9700",
    ], { RAO_STATE_DIR: dir });
    expect(r.code).toBe(1);
    expect(r.out).toContain("管理命令只能在 registry 所在机器上执行");
  }, 30000);
});

describe("rao revoke CLI", () => {
  const cli = (...args: string[]) => run(process.execPath, [
    CLI, ...args, "--registry", `127.0.0.1:${port}`,
  ], { RAO_STATE_DIR: dir });

  it("revokes a paired node; --restore lets the same key back", async () => {
    if (!existsSync(CLI)) {
      throw new Error("dist/cli.js missing — run `npm run build` before npm test");
    }
    const pc = await adminDial({
      cmd: "pair-create", adminToken: registry.adminToken,
      nodeId: "cli-revoke", roles: ["execute"],
    });
    const paired = await adminDial({
      cmd: "pair", code: pc.code, nodeId: "cli-revoke",
      noisePub: x25519Generate().pub.toString("base64"),
    });
    expect(paired?.type).toBe("paired");

    const rev = await cli("revoke", "cli-revoke");
    expect(rev.code).toBe(0);
    expect(rev.out).toContain("已撤销节点 cli-revoke");
    expect(registry.isNodeRevoked("cli-revoke")).toBe(true);

    const back = await cli("revoke", "cli-revoke", "--restore");
    expect(back.code).toBe(0);
    expect(registry.isNodeRevoked("cli-revoke")).toBe(false);

    // nothing to revoke
    const ghost = await cli("revoke", "no-such-node");
    expect(ghost.code).toBe(1);
    expect(ghost.out).toContain("撤销失败");
  }, 30000);
});

describe("rda_daemon.mjs pair persists granted roles", () => {
  it("node-key.json carries roles from the pair response", async () => {
    // 先由管理端铸造双角色配对码（管理令牌，非注册令牌）
    const pc = await adminDial({
      cmd: "pair-create", adminToken: registry.adminToken,
      nodeId: "daemon-node", roles: ["execute", "initiate"],
    });
    expect(pc?.type).toBe("pair-code");

    const home = join(dir, "daemon-home");
    await mkdir(home, { recursive: true });
    const r = await run(process.execPath, [
      DAEMON, "--home", home, "pair",
      "--master", `127.0.0.1:${port}`,
      "--node-id", "daemon-node", "--code", pc.code,
    ]);
    expect(r.out).toContain('"type":"paired"');
    const nk = JSON.parse(await readFile(join(home, "node-key.json"), "utf8"));
    expect(nk.roles).toEqual(["execute", "initiate"]);
    expect(nk.nodeId).toBe("daemon-node");
  }, 30000);
});

describe("ESM guard: no bare require() in sources", () => {
  it("src/**/*.ts and runtime .mjs use import/createRequire only", async () => {
    const offenders: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const entry of await readdir(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules") continue;
          await walk(full);
          continue;
        }
        if (!/\.(ts|mjs)$/.test(entry.name)) continue;
        const src = await readFile(full, "utf8");
        // 文件级允许：已有 createRequire(import.meta.url) 绑定（如 devices.ts
        // 的可选依赖 keyring）。未绑定的文件里出现裸 require 才是缺陷。
        if (src.includes("createRequire(import.meta.url)")) continue;
        src.split("\n").forEach((line, i) => {
          // 只认"用字符串字面量调用"的 require；跳过方法声明 / 属性调用
          if (/(?<![.\w$])require\s*\(\s*["'`]/.test(line)) {
            offenders.push(`${full}:${i + 1}: ${line.trim()}`);
          }
        });
      }
    };
    await walk(join(ROOT, "src"));
    expect(offenders).toEqual([]);
  });
});
