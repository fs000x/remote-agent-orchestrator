/**
 * 静态门禁：ESM 源码不得出现裸 require(（createRequire 绑定除外）。
 * 本仓库是 "type": "module"，一个漏网的 require 只会在运行时炸。
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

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
        if (src.includes("createRequire(import.meta.url)")) continue;
        src.split("\n").forEach((line, i) => {
          if (/(?<![.\w$])require\s*\(\s*["'`]/.test(line)) {
            offenders.push(`${full}:${i + 1}: ${line.trim()}`);
          }
        });
      }
    };
    await walk(join(ROOT, "src"));
    expect(offenders).toEqual([]);
  });

  it("no TypeScript source under src/runtime that is supposed to be zero-dependency JS", async () => {
    // the remaining runtime files are imported directly by the core; they
    // must stay dependency-free .mjs (no imports from outside src/runtime)
    const dir = join(ROOT, "src", "runtime");
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".mjs")) continue;
      const src = await readFile(join(dir, name), "utf8");
      for (const m of src.matchAll(/from\s+["']([^"']+)["']/g)) {
        const spec = m[1]!;
        expect(spec.startsWith("node:") || spec.startsWith("./"), `${name}: import ${spec}`).toBe(true);
      }
    }
  });
});
