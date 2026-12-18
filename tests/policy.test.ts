/**
 * Executor policy (DESIGN-V2 §11.2, §11.3): the six checks in order, path
 * normalisation, and the guards that are NOT a sandbox but must not be
 * bypassed by a prefix, a symlink or a relative path.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode, type Goal } from "../src/protocol.js";
import { ExecutorPolicy, advertisedWorkspace, isInside, normalizePath } from "../src/core/policy.js";

let root: string;
let home: string;
let work: string;
let allowed: string;

function policy(over: Partial<ConstructorParameters<typeof ExecutorPolicy>[0]> = {}, nodeId = "exec-1"): ExecutorPolicy {
  return new ExecutorPolicy({
    workspace: { allow: [allowed], default: allowed },
    initiators: "*",
    agents: ["builtin"],
    claudeAutoApprove: false,
    ensureWorkspace: false,
    ...over,
  }, nodeId, home);
}

function goal(over: Record<string, unknown> = {}): Goal {
  return {
    protocol: "rao/1",
    goalId: "g1",
    deviceId: "exec-1",
    objective: "x",
    agent: "builtin",
    workspace: allowed,
    plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi" }] },
    ...over,
  } as Goal;
}

const code = (r: ReturnType<ExecutorPolicy["validate"]>): string => (r.ok ? "ok" : r.code);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-policy-"));
  home = realpathSync.native(root);
  work = join(home, "work");
  allowed = join(work, "app");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(join(work, "other"), { recursive: true });
  // a directory that shares the allow-list entry as a string prefix
  mkdirSync(join(work, "app-evil"), { recursive: true });
  mkdirSync(join(home, "ws"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("path containment", () => {
  it("uses path.relative, so a shared prefix is not inside", () => {
    const app = normalizePath(allowed, home);
    const evil = normalizePath(join(work, "app-evil"), home);
    expect(isInside(app, app)).toBe(true);
    expect(isInside(join(app, "sub", "x.txt"), app)).toBe(true);
    expect(isInside(evil, app)).toBe(false);
    expect(isInside(work, app)).toBe(false);
  });

  it("normalises ~, relative segments and the nearest existing ancestor", () => {
    expect(normalizePath("~/ws", home)).toBe(normalizePath(join(home, "ws"), home));
    expect(normalizePath(join(allowed, "a", "..", "b"), home)).toBe(normalizePath(join(allowed, "b"), home));
    // a path that does not exist yet keeps its tail on the real ancestor
    const fresh = normalizePath(join(allowed, "new", "deep", "file.txt"), home);
    expect(isInside(fresh, normalizePath(allowed, home))).toBe(true);
    expect(fresh.endsWith(join("new", "deep", "file.txt"))).toBe(true);
  });

  it("a symlink pointing out of the workspace resolves to its real target and is refused", () => {
    const link = join(allowed, "escape");
    try {
      symlinkSync(join(work, "other"), link, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // symlink privilege missing (Windows without developer mode): the
      // junction fallback above normally works; if not, nothing to test here
      return;
    }
    const cwd = process.platform === "win32"
      ? join(link, "x") // realpath of a not-yet-existing child under a junction
      : join(link, "x");
    // direct cwd at the link itself is outside the workspace after realpath
    const p = policy();
    const r = p.validate(goal({
      plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "echo hi", cwd: link }] },
    }), "init");
    expect(code(r)).toBe(ErrorCode.WorkspaceDenied);
    void cwd;
  });

  it("Windows: drive case and separators are equivalent (skipped elsewhere)", () => {
    if (process.platform !== "win32") return;
    const upper = allowed.toUpperCase().replace(/\\/g, "/");
    const p = policy();
    const r = p.validate(goal({ workspace: upper }), "init");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.workspace).toBe(normalizePath(allowed, home));
  });
});

describe("advertised workspace (caps.workspace)", () => {
  it("expands ~ to an absolute path; empty config advertises nothing", () => {
    expect(advertisedWorkspace({ workspace: { allow: ["~/ws"], default: "~/ws" } }, home))
      .toBe(normalizePath(join(home, "ws"), home));
    expect(advertisedWorkspace({ workspace: { allow: [allowed], default: "" } }, home))
      .toBe(normalizePath(allowed, home));
    expect(advertisedWorkspace({ workspace: { allow: [], default: "" } }, home)).toBe("");
  });
});

describe("six-step validation", () => {
  it("accepts a well-formed goal and returns the normalised workspace", () => {
    const r = policy().validate(goal(), "init");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.workspace).toBe(normalizePath(allowed, home));
      expect(r.goal.workspace).toBe(r.workspace);
    }
  });

  it("1. initiator allow-list (\"*\" or nodeIds; [] denies all)", () => {
    expect(code(policy({ initiators: ["init-a", "init-b"] }).validate(goal(), "init-b"))).toBe("ok");
    expect(code(policy({ initiators: ["init-a"] }).validate(goal(), "init-b"))).toBe(ErrorCode.InitiatorDenied);
    expect(code(policy({ initiators: ["init-a"] }).validate(goal(), null))).toBe(ErrorCode.InitiatorDenied);
    expect(code(policy({ initiators: [] }).validate(goal(), "init-a"))).toBe(ErrorCode.InitiatorDenied);
    // the initiator check comes first: a denied initiator learns nothing else
    expect(code(policy({ initiators: [], agents: [] }).validate(goal(), "x"))).toBe(ErrorCode.InitiatorDenied);
  });

  it("2. agent backend: builtin default, claude needs to be listed, auto-approve needs the switch", () => {
    const p = policy();
    expect(code(p.validate(goal({ agent: "claude" }), "i"))).toBe(ErrorCode.AgentBackendDenied);
    const claudeOk = policy({ agents: ["builtin", "claude"] });
    expect(code(claudeOk.validate(goal({ agent: "claude" }), "i"))).toBe("ok");
    const approve = goal({ agent: "claude", constraints: { claudeAutoApprove: true } });
    expect(code(claudeOk.validate(approve, "i"))).toBe(ErrorCode.AgentBackendDenied);
    expect(code(policy({ agents: ["builtin", "claude"], claudeAutoApprove: true }).validate(approve, "i"))).toBe("ok");
  });

  it("3. ensureWorkspace needs the explicit switch", () => {
    const g = goal({
      workspace: join(allowed, "clone"),
      ensureWorkspace: { repoUrl: "https://example.invalid/r.git", path: join(allowed, "clone") },
    });
    expect(code(policy().validate(g, "i"))).toBe(ErrorCode.EnsureWorkspaceDenied);
    expect(code(policy({ ensureWorkspace: true }).validate(g, "i"))).toBe("ok");
  });

  it("4. workspace: default when absent, must exist and be allowed", () => {
    const p = policy();
    expect(code(p.validate(goal({ workspace: undefined }), "i"))).toBe("ok");
    expect(code(policy({ workspace: { allow: [allowed], default: "" } }).validate(goal({ workspace: undefined }), "i")))
      .toBe(ErrorCode.GoalInvalid);
    expect(code(p.validate(goal({ workspace: join(allowed, "missing") }), "i"))).toBe(ErrorCode.WorkspaceNotFound);
    expect(code(p.validate(goal({ workspace: join(work, "other") }), "i"))).toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal({ workspace: join(work, "app-evil") }), "i"))).toBe(ErrorCode.WorkspaceDenied);
    expect(code(policy({ workspace: { allow: [], default: allowed } }).validate(goal(), "i"))).toBe(ErrorCode.WorkspaceDenied);
    // ~ expands first; the expanded path must be on the allow-list
    expect(code(p.validate(goal({ workspace: "~/ws" }), "i"))).toBe(ErrorCode.WorkspaceDenied);
    const homeAllowed = policy({ workspace: { allow: ["~/ws"], default: "~/ws" } });
    expect(code(homeAllowed.validate(goal({ workspace: "~/ws" }), "i"))).toBe("ok");
  });

  it("5. ensureWorkspace.path must be inside the allow-list too", () => {
    const p = policy({ ensureWorkspace: true });
    const bad = goal({
      workspace: undefined,
      ensureWorkspace: { repoUrl: "https://example.invalid/r.git", path: join(work, "other", "clone") },
    });
    expect(code(p.validate(bad, "i"))).toBe(ErrorCode.WorkspaceDenied);
    const ok = goal({
      workspace: undefined,
      ensureWorkspace: { repoUrl: "https://example.invalid/r.git", path: join(allowed, "clone") },
    });
    const r = p.validate(ok, "i");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.workspace).toBe(normalizePath(join(allowed, "clone"), home));
      expect(r.goal.ensureWorkspace?.path).toBe(normalizePath(join(allowed, "clone"), home));
    }
  });

  it("6. every step path field must stay inside the workspace", () => {
    const p = policy();
    const step = (s: Record<string, unknown>) => ({ plan: { planner: "main-agent", steps: [{ id: "s1", ...s }] } });
    expect(code(p.validate(goal(step({ type: "shell", command: "x", cwd: join(allowed, "sub") })), "i"))).toBe("ok");
    expect(code(p.validate(goal(step({ type: "shell", command: "x", cwd: join(work, "other") })), "i")))
      .toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal(step({ type: "shell", command: "x", cwd: ".." })), "i"))).toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal(step({ type: "shell", command: "x", success: { fileExists: join(work, "other", "f") } })), "i")))
      .toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal(step({ type: "shell", command: "x", artifacts: [join(work, "other", "a")] })), "i")))
      .toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal({ plan: { planner: "main-agent", steps: [{ id: "s1", type: "wait_file", path: join(work, "other", "f") }] } }), "i")))
      .toBe(ErrorCode.WorkspaceDenied);
    expect(code(p.validate(goal({ plan: { planner: "main-agent", steps: [{ id: "s1", type: "artifact", paths: [join(work, "other", "a")] }] } }), "i")))
      .toBe(ErrorCode.WorkspaceDenied);

    // relative fields are resolved against the workspace and returned absolute
    const r = p.validate(goal(step({
      type: "shell", command: "x", cwd: "sub", success: { fileExists: "out/result.txt" }, artifacts: ["out/a.txt"],
    })), "i");
    expect(r.ok).toBe(true);
    if (r.ok) {
      const s = r.goal.plan!.steps[0] as { cwd?: string; success?: { fileExists?: string }; artifacts?: string[] };
      expect(s.cwd).toBe(normalizePath(join(allowed, "sub"), home));
      expect(s.success?.fileExists).toBe(normalizePath(join(allowed, "out", "result.txt"), home));
      expect(s.artifacts?.[0]).toBe(normalizePath(join(allowed, "out", "a.txt"), home));
    }
    // an absolute path naming the workspace itself is fine
    expect(code(p.validate(goal(step({ type: "shell", command: "x", cwd: allowed })), "i"))).toBe("ok");
    // ~ resolves to the home directory, which is outside the allow-list here
    expect(code(p.validate(goal(step({ type: "shell", command: "x", cwd: "~" })), "i"))).toBe(ErrorCode.WorkspaceDenied);
  });

  it("the goal handed to the engine is a copy: the caller's object is not mutated", () => {
    const g = goal({ plan: { planner: "main-agent", steps: [{ id: "s1", type: "shell", command: "x", cwd: "sub" }] } });
    const before = JSON.stringify(g);
    const r = policy().validate(g, "i");
    expect(r.ok).toBe(true);
    expect(JSON.stringify(g)).toBe(before);
  });

  it("an empty allow-list is reported as misconfigured (execute role cannot accept anything)", () => {
    const p = policy({ workspace: { allow: [], default: "" } });
    expect(p.misconfigured).toBe(true);
    expect(policy().misconfigured).toBe(false);
  });
});

void resolve;
void writeFileSync;
