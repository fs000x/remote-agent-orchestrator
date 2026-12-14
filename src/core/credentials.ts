/**
 * Node credentials: `core/credentials.json` (DESIGN-V2 §8).
 *
 * v2 has no passwords. Every form of access is "holds a key or a token file":
 *
 *   apiToken   CLI and local UI → local API (9730)
 *   mcpToken   MCP clients → MCP over HTTP (9731); reaches the 9 tools only
 *   node key   link authentication (written by `rao join`; P1 still reads the
 *              v1 `node-key.json`, see `linkIdentity`)
 *
 * The file is 0600 on POSIX. Windows has no such bit; the equivalent is that
 * it lives inside the user profile (the installer tightens the ACL of the
 * server's state directory). Tokens never go into URLs, logs or this repo.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import { statePaths } from "./paths.js";

export interface Credentials {
  apiToken: string;
  mcpToken: string;
  /** node identity on the server (v2 join) */
  nodeId?: string;
  priv?: string;
  pub?: string;
  roles?: Array<"execute" | "initiate" | "admin">;
  /** pinned server static public key */
  serverPub?: string;
  /** one-time join bundle token, present only until the first registration */
  enrollToken?: string;
}

/** 32 random bytes, base64url (no padding, safe in HTTP headers) */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** read + fill in whatever is missing (tokens are created on first start).
 *  synchronous on purpose: it runs on every process start. */
export function loadCredentials(path: string = statePaths().credentials): Credentials {
  let creds: Partial<Credentials> = {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (raw && typeof raw === "object") creds = raw as Partial<Credentials>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // a file that exists but cannot be read must never be silently replaced:
      // that would orphan every client holding the old token
      throw new Error(
        `${path}: unreadable credentials — repair, move away or delete the file`,
      );
    }
  }
  let changed = false;
  for (const key of ["apiToken", "mcpToken"] as const) {
    if (typeof creds[key] !== "string" || creds[key]!.length < 16) {
      creds[key] = generateToken();
      changed = true;
    }
  }
  if (changed) saveCredentials(creds as Credentials, path);
  return creds as Credentials;
}

export function saveCredentials(
  creds: Credentials,
  path: string = statePaths().credentials,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function rotateCredential(
  which: "apiToken" | "mcpToken",
  path: string = statePaths().credentials,
): Credentials {
  const creds = loadCredentials(path);
  creds[which] = generateToken();
  saveCredentials(creds, path);
  return creds;
}

/** constant-time token comparison; a length mismatch is simply "not equal" */
export function tokenEquals(presented: string, expected: string | undefined): boolean {
  if (!expected || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
