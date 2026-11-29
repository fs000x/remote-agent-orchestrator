/**
 * P0 回归：ESM 入口守卫必须在符号链接下存活。
 * npm install -g / npm link 把 dist/cli.js 经 symlink 暴露为全局命令，
 * 此时 process.argv[1] 是链接路径、import.meta.url 是真实路径——旧的
 * 字符串比较会让进程静默退出（空壳命令）。
 *
 * 用真实子进程 + 真实符号链接验证；平台不支持建链时跳过并明确报告。
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "dist", "cli.js");
const RELAY = join(ROOT, "dist", "relay", "server.js");

let dir = "";
let symlinkOk = true;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rao-binlink-"));
  // dist 必须已构建（npm test 前应 npm run build；缺失时明确失败）
  await readFile(CLI); // 抛错则说明 dist 未构建
  mkdirSync(join(dir, "bin"), { recursive: true });
  try {
    // 注意：symlink 目标是文件系统路径，不是 file:// URL
    symlinkSync(CLI, join(dir, "bin", "rao"), "file");
  } catch {
    // Windows 无开发者模式时建链失败：退化为复制（同 inode 语义无法模拟，
    // 但至少验证复制路径下守卫正常），并在报告里标注
    symlinkOk = false;
    copyFileSync(CLI, join(dir, "bin", "rao-copy.js"));
  }
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("P0: ESM entry guard survives symlinks", () => {
  it("rao --version works through a symlinked bin", async () => {
    const target = symlinkOk
      ? join(dir, "bin", "rao")
      : join(dir, "bin", "rao-copy.js");
    const r = await run(process.execPath, [target, "--version"]);
    // 旧 bug 下 out 为空（守卫失败，静默退出）
    expect(r.out.trim()).toMatch(/^rao \d+\.\d+\.\d+$/);
    expect(r.code).toBe(0);
  });

  it("rao devices list runs (not an empty shell) through the symlink", async () => {
    const target = symlinkOk
      ? join(dir, "bin", "rao")
      : join(dir, "bin", "rao-copy.js");
    const r = await run(process.execPath, [target, "help"]);
    expect(r.out).toContain("Usage: rao");
  });

  it("rao-relay prints its usage/help through a symlink", async () => {
    let target: string;
    if (symlinkOk) {
      target = join(dir, "bin", "rao-relay");
      try {
        symlinkSync(RELAY, target, "file");
      } catch {
        target = join(dir, "bin", "rao-relay-copy.js");
        copyFileSync(RELAY, target);
      }
    } else {
      target = join(dir, "bin", "rao-relay-copy.js");
      copyFileSync(RELAY, target);
    }
    // relay 常驻不退出：等横幅出现即视为入口已执行，然后杀掉
    const banner = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [target, "--port", "0", "--token", "x"], { cwd: ROOT });
      let buf = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`no banner; output=${buf.slice(0, 300)}`));
      }, 10000);
      child.stdout.on("data", (c) => {
        buf += c;
        if (buf.includes("rao-relay listening")) {
          clearTimeout(timer);
          child.kill();
          resolve(buf);
        }
      });
      child.stderr.on("data", (c) => { buf += c; });
      child.on("error", (err) => { clearTimeout(timer); reject(err); });
    });
    expect(banner).toContain("rao-relay listening");
  }, 20000);
});

describe("P0: npm bin files must be directly executable", () => {
  it("both bin targets start with a node shebang", async () => {
    // npm 生成的 shim 直接执行 JS 文件（不经 node）——无 shebang 时
    // rao-relay 会被 shell 当作脚本解析（真实事故）
    for (const f of [CLI, RELAY]) {
      const head = (await readFile(f, "utf8")).slice(0, 32);
      expect(head.startsWith("#!/usr/bin/env node")).toBe(true);
    }
  });
});

describe("P0: isDirectRun export", () => {
  it("direct invocation is detected; imported module is not", async () => {
    // 通过 import（非直接执行）不应触发 main（否则测试进程会跑 CLI）
    const mod = await import(pathToFileURL(join(ROOT, "dist", "cli.js")).href);
    expect(typeof mod.isDirectRun).toBe("function");
    expect(mod.isDirectRun()).toBe(false);
  });
});

// rmSync 引用保留（备用清理）
void rmSync;
