/**
 * Small file helpers shared by the core: atomic writes that survive Windows,
 * strict JSON parsing with a position in the error, and secret redaction.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** rename() over an existing file, retrying the Windows transients: antivirus,
 *  search indexers and asynchronous flushing hold the target for a moment.
 *  Same lesson as the ENOTEMPTY of `rm(recursive)` (AGENTS.md §8). */
export async function renameWithRetries(
  from: string,
  to: string,
  attempts = 6,
  delayMs = 40,
): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient =
        code === "EPERM" || code === "EBUSY" || code === "EACCES" ||
        code === "ENOTEMPTY" || code === "EEXIST";
      if (!transient || i >= attempts) throw err;
      await sleepMs(delayMs * i);
    }
  }
}

/** Write a file atomically (tmp + rename). `mode` applies when the file is
 *  created; an existing file keeps its mode, as POSIX demands. */
export async function writeFileAtomic(
  path: string,
  data: string,
  opts: { mode?: number } = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(tmp, data, { encoding: "utf8", mode: opts.mode ?? 0o600 });
  try {
    await renameWithRetries(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => { /* best effort */ });
    throw err;
  }
}

/** synchronous twin of writeFileAtomic for callers that cannot await
 *  (event handlers writing small state files): tmp + rename, retrying the
 *  Windows transients with a short blocking backoff */
export function writeFileAtomicSync(
  path: string,
  data: string,
  opts: { mode?: number; attempts?: number; delayMs?: number } = {},
): void {
  const attempts = opts.attempts ?? 6;
  const delayMs = opts.delayMs ?? 40;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, data, { encoding: "utf8", mode: opts.mode ?? 0o600 });
  for (let i = 1; ; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient =
        code === "EPERM" || code === "EBUSY" || code === "EACCES" ||
        code === "ENOTEMPTY" || code === "EEXIST";
      if (!transient || i >= attempts) {
        try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs * i);
    }
  }
}

/** A config/state file that could not be parsed or failed validation. */
export class FileError extends Error {
  constructor(
    message: string,
    readonly path: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super(message);
    this.name = "FileError";
  }
}

/** JSON.parse that reports where it failed. Node 20's JSON.parse messages carry
 *  only an offset, so the line and column are derived from it. */
export function parseJsonStrict(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    const msg = String((err as Error).message).replace(/^JSON\.parse: /, "");
    const lm = /line (\d+)(?: column (\d+))?/.exec(msg);
    let line = lm ? Number(lm[1]) : undefined;
    let column = lm && lm[2] ? Number(lm[2]) : undefined;
    if (line === undefined) {
      const pm = /position (\d+)/.exec(msg);
      if (pm) {
        const off = Number(pm[1]);
        const before = text.slice(0, off);
        line = before.split("\n").length;
        column = off - before.lastIndexOf("\n");
      }
    }
    const where = line !== undefined ? ` (line ${line}${column ? `, column ${column}` : ""})` : "";
    throw new FileError(`${path}: invalid JSON${where} — ${msg}`, path, line, column);
  }
}

// token characters only: `\S+` would run past the closing quote of a JSON
// string and the redacted line could no longer be parsed
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer ***"],
  [/rao-join:\/\/[A-Za-z0-9_-]+/g, "rao-join://***"],
  [/"tok"\s*:\s*"[^"]*"/g, '"tok":"***"'],
];

/** Mask anything that must never reach a log or an API response: bearer
 *  tokens, join bundles, and the secrets registered with `addSecret`. */
export class Redactor {
  private readonly secrets = new Set<string>();

  addSecret(secret: string | undefined | null): void {
    if (secret && secret.length >= 8) this.secrets.add(secret);
  }

  text(input: string): string {
    let out = input;
    for (const [pat, repl] of SECRET_PATTERNS) out = out.replace(pat, repl);
    for (const s of this.secrets) out = out.split(s).join("***");
    return out;
  }

  /** apply to every string in a JSON-ish value */
  json<T>(value: T): T {
    return JSON.parse(this.text(JSON.stringify(value))) as T;
  }
}
