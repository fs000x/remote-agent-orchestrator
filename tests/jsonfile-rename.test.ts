/**
 * renameWithRetries / writeFileAtomic against forced failures.
 *
 * The Windows transients (EPERM, EBUSY, EACCES, ENOTEMPTY: antivirus, search
 * indexers and asynchronous flushing hold the target for a moment) cannot be
 * produced on demand on a real file system, and Linux reports a different,
 * permanent code for the mistakes a test can produce (EISDIR). So rename is
 * replaced by a stub that fails a chosen number of times with a chosen code.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stub = { code: "EPERM", times: 0, calls: 0 };

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      stub.calls++;
      if (stub.times > 0) {
        stub.times--;
        throw Object.assign(new Error(`stub ${stub.code}`), { code: stub.code });
      }
      return actual.rename(from, to);
    },
  };
});

const { renameWithRetries, writeFileAtomic } = await import("../src/core/jsonfile.js");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rao-rename-"));
  Object.assign(stub, { code: "EPERM", times: 0, calls: 0 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("renameWithRetries", () => {
  it("rides out the Windows transients: EPERM, EBUSY, EACCES, ENOTEMPTY, EEXIST", async () => {
    for (const code of ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY", "EEXIST"]) {
      const from = join(root, `from-${code}`);
      const to = join(root, `to-${code}`);
      await writeFileAtomic(from, "payload"); // its own rename is not stubbed to fail
      // two held moments, then the target is released
      Object.assign(stub, { code, times: 2, calls: 0 });
      await renameWithRetries(from, to, 6, 5);
      expect(stub.calls, code).toBe(3);
      expect(readFileSync(to, "utf8")).toBe("payload");
    }
  });

  it("waits a growing delay between attempts", async () => {
    const from = join(root, "a");
    const to = join(root, "b");
    await writeFileAtomic(from, "payload");
    Object.assign(stub, { times: 2, calls: 0 });
    const t0 = Date.now();
    await renameWithRetries(from, to, 6, 20);
    // 20 ms after the first failure, 40 ms after the second
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    expect(readFileSync(to, "utf8")).toBe("payload");
  });

  it("gives up after `attempts` failures and rethrows the last error", async () => {
    Object.assign(stub, { times: 99 });
    await expect(renameWithRetries("a", "b", 3, 1)).rejects.toThrow("stub EPERM");
    expect(stub.calls).toBe(3);
  });

  it("does not retry a permanent error", async () => {
    for (const code of ["ENOENT", "EISDIR", "ENOTDIR", "EXDEV"]) {
      Object.assign(stub, { code, times: 5, calls: 0 });
      await expect(renameWithRetries("a", "b")).rejects.toThrow(`stub ${code}`);
      expect(stub.calls, code).toBe(1);
    }
  });
});

describe("writeFileAtomic under a failing rename", () => {
  it("leaves the old content and no tmp file behind when the rename never succeeds", async () => {
    const file = join(root, "state.json");
    await writeFileAtomic(file, "old");
    Object.assign(stub, { times: 99 });
    await expect(writeFileAtomic(file, "new")).rejects.toThrow("stub EPERM");
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(readdirSync(root)).toEqual(["state.json"]);
  });

  it("replaces the content once the target is released", async () => {
    const file = join(root, "state.json");
    await writeFileAtomic(file, "old");
    Object.assign(stub, { times: 1 });
    await writeFileAtomic(file, "new");
    // no assertion on the call count: the real rename over an existing file
    // may itself need a retry on Windows — that is the lesson being encoded
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(readdirSync(root)).toEqual(["state.json"]);
  });
});
