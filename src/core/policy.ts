/**
 * Executor policy (DESIGN-V2 §11.2, §11.3): enforced in the executor, never
 * relied on from the initiator. It answers "who may make this machine do
 * what", not "keep commands inside a directory" — the whitelist is a guard
 * against mis-dispatch, NOT a sandbox (and must never be called one).
 *
 * Six checks, in order, before the engine starts:
 *   1 initiator allowed            INITIATOR_DENIED
 *   2 agent / claudeAutoApprove    AGENT_BACKEND_DENIED
 *   3 ensureWorkspace enabled      ENSURE_WORKSPACE_DENIED
 *   4 workspace exists + allowed   WORKSPACE_NOT_FOUND / WORKSPACE_DENIED
 *   5 ensureWorkspace.path allowed WORKSPACE_DENIED
 *   6 step paths inside workspace  WORKSPACE_DENIED
 *
 * Paths are normalised (home, resolve, realpath of the nearest existing
 * ancestor, Windows case/separators, macOS /private) and compared with
 * path.relative — never a string prefix, so /work-evil does not match /work.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ErrorCode, type ErrorCodeValue, type Goal } from "../protocol.js";

export interface ExecutorPolicyConfig {
  workspace: { allow: string[]; default: string };
  initiators: "*" | string[];
  agents: Array<"builtin" | "claude">;
  claudeAutoApprove: boolean;
  ensureWorkspace: boolean;
  env?: Record<string, string>;
}

export interface PolicyOk {
  ok: true;
  /** workspace the goal runs in, normalised absolute */
  workspace: string;
  /** the goal with its path fields rewritten to normalised absolute paths */
  goal: Goal & { workspace?: string };
}

export interface PolicyDenied {
  ok: false;
  code: ErrorCodeValue;
  reason: string;
}

export type PolicyResult = PolicyOk | PolicyDenied;

const deny = (code: ErrorCodeValue, reason: string): PolicyDenied => ({ ok: false, code, reason });

/** expand a leading ~ and resolve against `base` */
export function expandPath(p: string, base: string = process.cwd(), home = homedir()): string {
  let s = p.trim();
  if (s === "~") s = home;
  else if (s.startsWith("~/") || s.startsWith("~\\")) s = join(home, s.slice(2));
  return resolve(base, s);
}

/** realpath of the nearest existing ancestor, then the remaining segments
 *  put back (a clone target does not exist yet). Windows: junction / 8.3 /
 *  case are normalised by realpath and lowercased after. */
export function normalizePath(p: string, home = homedir(), base = process.cwd()): string {
  let abs = expandPath(p, base, home);
  // walk up to the nearest ancestor that exists
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      abs = tail.length ? join(real, ...tail.reverse()) : real;
      break;
    } catch {
      const parent = resolve(cur, "..");
      if (parent === cur) break; // root, nothing exists: keep resolved text
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
  if (process.platform === "win32") abs = abs.toLowerCase().replace(/\//g, sep);
  return abs;
}

/** containment by path.relative: "" or a path that does not start with ".."
 *  and is not absolute. Both sides must be normalised. */
export function isInside(child: string, root: string): boolean {
  let c = child;
  let r = root;
  if (process.platform === "win32") {
    c = c.toLowerCase();
    r = r.toLowerCase();
  }
  const rel = relative(r, c);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** the workspace a node advertises in its caps (the server directory shows
 *  it to initiators, and `rao run` copies it into goal.workspace). It must
 *  be an absolute path: the executor's `default`/`allow[0]` may be written
 *  with `~`, and that would fail the goal schema on the initiator side. */
export function advertisedWorkspace(cfg: ExecutorPolicyConfig, home = homedir()): string {
  const raw = (cfg.workspace.default || cfg.workspace.allow[0] || "").trim();
  return raw ? normalizePath(raw, home) : "";
}

export class ExecutorPolicy {
  private readonly allow: string[];
  private readonly def: string;
  private readonly home: string;

  constructor(
    private readonly cfg: ExecutorPolicyConfig,
    private readonly nodeId: string,
    home = homedir(),
  ) {
    this.home = home;
    // the allow list is normalised once; entries may use ~
    this.allow = cfg.workspace.allow.map((p) => normalizePath(p, home));
    this.def = cfg.workspace.default.trim() ? normalizePath(cfg.workspace.default, home) : "";
  }

  /** true when no goal can ever be accepted (execute role with no allow-list) */
  get misconfigured(): boolean {
    return this.allow.length === 0;
  }

  private allowed(p: string): boolean {
    return this.allow.some((root) => isInside(p, root));
  }

  /** six-step validation; returns the goal with normalised paths */
  validate(raw: unknown, initiatorId: string | null): PolicyResult {
    const goal = raw as Goal;
    const gid = (goal as { goalId?: string })?.goalId ?? "?";

    // 1. who is asking
    if (this.cfg.initiators !== "*") {
      if (!initiatorId || !this.cfg.initiators.includes(initiatorId)) {
        return deny(ErrorCode.InitiatorDenied, `initiator ${initiatorId ?? "(none)"} is not allowed to dispatch to ${this.nodeId}`);
      }
    }

    // 2. which backend may run (claude needs the explicit switch)
    const agent = goal.agent ?? "builtin";
    if (!this.cfg.agents.includes(agent as "builtin" | "claude")) {
      return deny(ErrorCode.AgentBackendDenied, `agent "${agent}" is not enabled on ${this.nodeId}`);
    }
    if (agent === "claude" && goal.constraints?.claudeAutoApprove === true && !this.cfg.claudeAutoApprove) {
      return deny(ErrorCode.AgentBackendDenied, "claudeAutoApprove is not enabled on this executor");
    }

    // 3. cloning a workspace needs the explicit switch
    const ews = goal.ensureWorkspace;
    if (ews && !this.cfg.ensureWorkspace) {
      return deny(ErrorCode.EnsureWorkspaceDenied, "ensureWorkspace is not enabled on this executor");
    }

    // 4. workspace exists and is allowed (default when the goal names none)
    const requested = (goal.workspace ?? "").trim();
    let wsText = requested || this.def;
    if (!wsText) {
      return deny(ErrorCode.GoalInvalid, "goal has no workspace and the executor has no default workspace");
    }
    if (!requested && ews) wsText = ews.path; // clone target doubles as workspace
    if (ews && requested && normalizePath(requested, this.home) !== normalizePath(ews.path, this.home)) {
      return deny(ErrorCode.WorkspaceDenied, "goal.workspace and ensureWorkspace.path differ");
    }
    const workspace = normalizePath(wsText, this.home);
    if (!this.allowed(workspace)) {
      return deny(ErrorCode.WorkspaceDenied, `workspace ${workspace} is not in the executor allow-list`);
    }
    if (!ews) {
      if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
        return deny(ErrorCode.WorkspaceNotFound, `workspace ${workspace} does not exist`);
      }
    }

    // 5. the clone target must be inside the allow-list too
    if (ews) {
      const target = normalizePath(ews.path, this.home);
      if (!this.allowed(target)) {
        return deny(ErrorCode.WorkspaceDenied, `ensureWorkspace.path ${target} is not in the executor allow-list`);
      }
    }

    // 6. every path a step touches must be inside the workspace
    const limit = (field: string, value: string): string | PolicyDenied => {
      const abs = normalizePath(value, this.home, workspace);
      if (!this.allowed(abs) || !isInside(abs, workspace)) {
        return deny(ErrorCode.WorkspaceDenied, `${field} ${abs} is outside workspace ${workspace}`);
      }
      return abs;
    };
    const out = JSON.parse(JSON.stringify(goal)) as Goal & { workspace?: string };
    out.workspace = workspace;
    if (out.ensureWorkspace) out.ensureWorkspace.path = normalizePath(out.ensureWorkspace.path, this.home);
    for (const step of out.plan?.steps ?? []) {
      if (step.type === "shell") {
        if (step.cwd !== undefined) {
          const r = limit(`step ${step.id}.cwd`, step.cwd);
          if (typeof r !== "string") return r;
          step.cwd = r;
        }
        if (step.success?.fileExists !== undefined) {
          const r = limit(`step ${step.id}.success.fileExists`, step.success.fileExists);
          if (typeof r !== "string") return r;
          step.success.fileExists = r;
        }
        if (step.artifacts) {
          const list: string[] = [];
          for (const a of step.artifacts) {
            const r = limit(`step ${step.id}.artifacts`, a);
            if (typeof r !== "string") return r;
            list.push(r);
          }
          step.artifacts = list;
        }
      } else if (step.type === "artifact") {
        if (step.cwd !== undefined) {
          const r = limit(`step ${step.id}.cwd`, step.cwd);
          if (typeof r !== "string") return r;
          step.cwd = r;
        }
        const paths: string[] = [];
        for (const a of step.paths) {
          const r = limit(`step ${step.id}.paths`, a);
          if (typeof r !== "string") return r;
          paths.push(r);
        }
        step.paths = paths;
      } else if (step.type === "wait_file") {
        const r = limit(`step ${step.id}.path`, step.path);
        if (typeof r !== "string") return r;
        step.path = r;
      }
    }
    void gid;
    return { ok: true, workspace, goal: out };
  }
}
