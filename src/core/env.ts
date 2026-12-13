/**
 * Tool environment snapshot (DESIGN-V2 §13.5): `core/env.json`.
 *
 * A core started by a service manager does not get the PATH the user set in
 * their profile — systemd, launchd and the Task Scheduler all start from a
 * bare environment — so "works in the terminal, command not found as a
 * service". The user therefore hands the PATH over from a shell (`rao env
 * refresh`, `rao service install`, `rao join`) and the core builds the
 * environment of executor steps from it.
 *
 * Only PATH (and PATHEXT on Windows) is recorded, never the whole
 * environment: the rest is where secrets live.
 */
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { FileError, parseJsonStrict, writeFileAtomic } from "./jsonfile.js";
import { statePaths } from "./paths.js";

export const EnvSnapshotSchema = z.object({
  v: z.literal(1),
  capturedMs: z.number().int(),
  PATH: z.string(),
  PATHEXT: z.string().optional(),
});
export type EnvSnapshot = z.infer<typeof EnvSnapshotSchema>;

/** what a shell hands over; extra keys are refused, not recorded */
export const EnvHandoverSchema = z.object({
  PATH: z.string().min(1),
  PATHEXT: z.string().min(1).optional(),
}).strict();
export type EnvHandover = z.infer<typeof EnvHandoverSchema>;

export async function loadEnvSnapshot(path: string = statePaths().env): Promise<EnvSnapshot | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const raw = parseJsonStrict(text, path);
  const r = EnvSnapshotSchema.safeParse(raw);
  if (!r.success) {
    throw new FileError(
      `${path}: invalid environment snapshot — ${r.error.issues.map((i) => i.message).join("; ")}`,
      path,
    );
  }
  return r.data;
}

export async function saveEnvSnapshot(
  handover: EnvHandover,
  path: string = statePaths().env,
  capturedMs = Date.now(),
): Promise<EnvSnapshot> {
  const snap: EnvSnapshot = { v: 1, capturedMs, ...handover };
  await writeFileAtomic(path, `${JSON.stringify(snap, null, 2)}\n`);
  return snap;
}

/** The environment of an executor step: the core's own (SYSTEMROOT and
 *  friends must survive on Windows), with PATH and PATHEXT from the snapshot
 *  when there is one, and the configured overrides on top. */
export function execEnvironment(
  snapshot: EnvSnapshot | null,
  overrides: Record<string, string>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (snapshot) {
    env.PATH = snapshot.PATH;
    if (snapshot.PATHEXT) env.PATHEXT = snapshot.PATHEXT;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === "") delete env[k]; // "" removes a variable
    else env[k] = v;
  }
  return env;
}
