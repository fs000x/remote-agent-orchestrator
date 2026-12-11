/**
 * 护栏自检：tests/setup/sandbox-home.ts 必须对每个测试文件生效。
 * 若 vitest.config.ts 的 setupFiles 被删，这里先失败——护栏不在时，
 * 漏设 RAO_STATE_DIR 的用例会静默写进开发机真实 ~/.rao（AGENTS.md §8）。
 */
import { homedir, tmpdir } from "node:os";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";

describe("test sandbox HOME guard", () => {
  it("runs every test file under a per-file temp HOME", () => {
    expect(homedir().startsWith(tmpdir())).toBe(true);
    expect(basename(homedir())).toMatch(/^rao-test-home-/);
  });

  it("does not inherit RAO_STATE_DIR from the developer shell", () => {
    expect(process.env.RAO_STATE_DIR).toBeUndefined();
  });
});
