/**
 * State directory layout (DESIGN-V2 §12.1).
 *
 * `RAO_STATE_DIR` is the only environment override left — the test sandbox
 * depends on it (AGENTS.md §8). Everything else comes from `core/config.json`.
 * The location is the same on all three platforms: `~/.rao`
 * (`%USERPROFILE%\.rao` on Windows).
 */
import { homedir } from "node:os";
import { join } from "node:path";

export function stateDir(): string {
  return process.env.RAO_STATE_DIR || join(homedir(), ".rao");
}

export interface StatePaths {
  root: string;
  coreDir: string;
  config: string;
  /** 0600 — local API token, MCP token, node identity */
  credentials: string;
  /** 0600 — tool environment snapshot (PATH etc., no secrets) */
  env: string;
  /** instance discovery: pid / instanceId / version / ports */
  runtime: string;
  log: string;
  stateDir: string;
  goals: string;
  dags: string;
  reports: string;
  ledger: string;
  exec: string;
}

export function statePaths(root: string = stateDir()): StatePaths {
  const coreDir = join(root, "core");
  const state = join(root, "state");
  return {
    root,
    coreDir,
    config: join(coreDir, "config.json"),
    credentials: join(coreDir, "credentials.json"),
    env: join(coreDir, "env.json"),
    runtime: join(coreDir, "runtime.json"),
    log: join(root, "core.log"),
    stateDir: state,
    goals: join(state, "goals"),
    dags: join(state, "dags"),
    reports: join(state, "reports"),
    ledger: join(state, "ledger.json"),
    exec: join(state, "exec"),
  };
}
