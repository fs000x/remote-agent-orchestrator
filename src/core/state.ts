/**
 * State cleanup (DESIGN-V2 §15.5).
 *
 * On-disk goal and DAG records are kept 30 days, at most 2000 of each kind;
 * whichever limit hits first. A non-terminal record is never removed: it is
 * what restart recovery reads. Leftover `.tmp` files of writes that died with
 * the process go after an hour.
 *
 * The core calls this at start and then hourly. It only parses the files it
 * is about to remove, so a directory of thousands of finished goals does not
 * cost a full read on every round.
 */
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { TERMINAL_STATES } from "../protocol.js";
import { LIMITS } from "../protocol.js";
import type { StatePaths } from "./paths.js";

const STALE_TMP_MS = 3_600_000;

interface Swept {
  removed: string[];
}

async function sweepKind(
  dir: string,
  prefix: string,
  isTerminal: (rec: Record<string, unknown>) => boolean,
  now: number,
  limits: { maxFiles: number; maxAgeMs: number },
): Promise<Swept> {
  const removed: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: Array<{ name: string; mtimeMs: number }> = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const full = join(dir, ent.name);
    if (ent.name.endsWith(".tmp")) {
      const st = await stat(full).catch(() => null);
      if (st && now - st.mtimeMs > STALE_TMP_MS) {
        await rm(full, { force: true, maxRetries: 5, retryDelay: 50 });
        removed.push(ent.name);
      }
      continue;
    }
    if (!ent.name.startsWith(prefix) || !ent.name.endsWith(".json")) continue;
    const st = await stat(full).catch(() => null);
    if (st) files.push({ name: ent.name, mtimeMs: st.mtimeMs });
  }
  // oldest first; the mtime of a finished record is when it was written last
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const excess = Math.max(0, files.length - limits.maxFiles);
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    const tooMany = i < excess;
    const tooOld = now - f.mtimeMs > limits.maxAgeMs;
    if (!tooMany && !tooOld) continue;
    const full = join(dir, f.name);
    let rec: Record<string, unknown> | null = null;
    try {
      rec = JSON.parse(await readFile(full, "utf8")) as Record<string, unknown>;
    } catch {
      rec = null;
    }
    // unparseable: nothing can ever read it again — but only once it is a
    // candidate, so a half-written file is not mistaken for garbage
    if (rec && !isTerminal(rec)) continue;
    await rm(full, { force: true, maxRetries: 5, retryDelay: 50 });
    removed.push(f.name);
  }
  return { removed };
}

export interface CleanupReport {
  goalsRemoved: string[];
  dagsRemoved: string[];
}

export async function cleanupState(
  paths: Pick<StatePaths, "goals" | "dags">,
  now = Date.now(),
  limits: { maxFiles?: number; maxAgeMs?: number } = {},
): Promise<CleanupReport> {
  const maxFiles = limits.maxFiles ?? LIMITS.stateMaxFiles;
  const maxAgeMs = limits.maxAgeMs ?? LIMITS.stateRetentionMs;
  const goals = await sweepKind(
    paths.goals,
    "",
    (rec) => TERMINAL_STATES.includes(rec.state as never),
    now,
    { maxFiles, maxAgeMs },
  );
  const dags = await sweepKind(
    paths.dags,
    "dag-",
    // an unfinished DAG is finished by the next start (marked interrupted);
    // until then its record says what was dispatched
    (rec) => typeof rec.finishedMs === "number",
    now,
    { maxFiles, maxAgeMs },
  );
  return { goalsRemoved: goals.removed, dagsRemoved: dags.removed };
}
