/**
 * Audit log tail reads backwards from the file end (bounded chunks) instead
 * of loading the whole up-to-10 MB file for every poll.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit.js";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("audit log tail", () => {
  it("returns the last n entries across multiple read chunks and without a trailing newline", () => {
    root = mkdtempSync(join(tmpdir(), "rao-audit-"));
    const file = join(root, "audit.log");
    const log = new AuditLog(file);
    for (let i = 0; i < 2000; i++) log.write("evt", { i, pad: "x".repeat(40) });
    const tail = log.tail(5);
    expect(tail).toHaveLength(5);
    expect(tail.map((x) => x.i)).toEqual([1995, 1996, 1997, 1998, 1999]);
    expect(tail[4]).toMatchObject({ event: "evt", i: 1999 });
    const many = log.tail(1000);
    expect(many).toHaveLength(1000);
    expect(many[0]).toMatchObject({ event: "evt", i: 1000 });
    expect(many[999]).toMatchObject({ event: "evt", i: 1999 });

    // a file that does not end with a newline still yields the final line
    writeFileSync(file, `${JSON.stringify({ event: "a" })}\n${JSON.stringify({ event: "b" })}`);
    expect(log.tail(2)).toEqual([{ event: "a" }, { event: "b" }]);
    expect(log.tail(1)).toEqual([{ event: "b" }]);
  });
});
