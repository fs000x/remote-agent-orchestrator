/**
 * Shell invocation of the engine (rda.mjs): commands that START with a
 * quoted executable path, pipelines and `&&` combinations.
 *
 * Windows field bug (fixed in P2, §11.4): cmd /d /s /c strips the first and
 * last quote of its argument, so `"C:\Program Files\nodejs\node.exe" -v`
 * became `C:\Program` → `'C:\Program' is not recognized`. The fix wraps the
 * whole command in one more pair of quotes.
 */
import { describe, expect, it } from "vitest";
import { runShell } from "../src/runtime/rda.mjs";

describe("shellInvocation", () => {
  it("a command that starts with a quoted executable path runs", async () => {
    const cmd = `"${process.execPath}" -e "console.log('quoted-ok')"`;
    const r = await runShell(cmd, { timeoutMs: 15_000 });
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("quoted-ok");
  });

  it("pipes and && combinations keep working", async () => {
    const r = await runShell(`echo one && echo two | node -e "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>console.log(s.trim().toUpperCase()))"`, { timeoutMs: 15_000 });
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout).toContain("one");
    expect(r.stdout).toContain("TWO");
  });

  it("a failing command reports its exit code", async () => {
    const r = await runShell(`node -e "process.exit(3)"`, { timeoutMs: 15_000 });
    expect(r.returncode).toBe(3);
  });

  it("the environment option reaches the child", async () => {
    const r = await runShell(`node -e "console.log(process.env.RAO_SHELL_TEST)"`, {
      timeoutMs: 15_000,
      env: { ...process.env, RAO_SHELL_TEST: "env-ok" },
    });
    expect(r.returncode, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("env-ok");
  });
});
