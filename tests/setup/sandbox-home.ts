/**
 * 测试环境卫生护栏（AGENTS.md §8：测试不得污染真实 ~/.rao）。
 *
 * 每个测试文件在独立的临时 HOME 中运行，并清除继承来的 RAO_STATE_DIR：
 * 漏设 RAO_STATE_DIR 的代码路径（`join(homedir(), ".rao")`）只会落进沙箱，
 * 不会读到开发机的真实配对/令牌（读到会导致误报），也不会写坏它们。
 *
 * 文件结束时若沙箱里出现了 `.rao`，说明有用例依赖默认状态目录——直接失败，
 * 让遗漏在 CI 暴露，而不是悄悄写进沙箱。
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const sandbox = mkdtempSync(join(tmpdir(), "rao-test-home-"));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox; // homedir() reads USERPROFILE on win32
delete process.env.RAO_STATE_DIR;

afterAll(() => {
  const stateDir = join(sandbox, ".rao");
  const leaked = existsSync(stateDir);
  const files = leaked ? readdirSync(stateDir) : [];
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (leaked) {
    throw new Error(
      `test wrote to the default state dir ~/.rao (${files.join(", ") || "empty dir"}); ` +
      "point RAO_STATE_DIR at a mkdtemp dir (AGENTS.md §8)");
  }
});
