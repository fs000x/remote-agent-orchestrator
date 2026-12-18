/**
 * Audit log of the rao server (DESIGN-V2 §14.3): JSON Lines, rotated at
 * 10 MB keeping 5 copies. Never holds tokens, keys or goal bodies — the
 * callers pass ids, names and reasons only, and the redactor scrubs the
 * remaining shapes (Bearer, join bundles) as a last line of defence.
 */
import {
  appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync,
} from "node:fs";
import { dirname } from "node:path";
import { Redactor } from "./jsonfile.js";

const MAX_BYTES = 10 * 1024 * 1024;
const KEEP = 5;
/** bounded backwards read: a 10 MB audit file must not be loaded whole */
const TAIL_CHUNK_BYTES = 64 * 1024;
const TAIL_MAX_READ_BYTES = 8 * 1024 * 1024;

export class AuditLog {
  private readonly redactor = new Redactor();

  constructor(readonly file: string | null) {}

  /** one event per line. A write failure never takes the server down. */
  write(event: string, fields: Record<string, unknown> = {}): void {
    if (!this.file) return;
    const line = JSON.stringify(this.redactor.json({ ts: new Date().toISOString(), event, ...fields }));
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      this.rotateIfNeeded();
      appendFileSync(this.file, `${line}\n`);
    } catch { /* audit must not fail the operation it records */ }
  }

  private rotateIfNeeded(): void {
    if (!this.file || !existsSync(this.file)) return;
    if (statSync(this.file).size < MAX_BYTES) return;
    for (let i = KEEP - 1; i >= 1; i--) {
      try { renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`); } catch { /* absent */ }
    }
    try { renameSync(this.file, `${this.file}.1`); } catch { /* held */ }
  }

  /** the last n entries (parsed objects when possible), read from the file's
   *  tail in bounded chunks instead of loading the whole (up to 10 MB) file */
  tail(n: number): Array<Record<string, unknown>> {
    if (!this.file || !existsSync(this.file)) return [];
    const count = Math.max(1, Math.min(1000, Math.floor(n) || 50));
    let fd: number | null = null;
    try {
      fd = openSync(this.file, "r");
      const size = fstatSync(fd).size;
      if (size === 0) return [];
      let pos = size;
      let buf = Buffer.alloc(0);
      let newlines = 0;
      // count + 1 newlines guarantees at least `count` complete lines after
      // discarding a possibly-partial first line of the backwards buffer
      while (pos > 0 && newlines < count + 1 && size - pos < TAIL_MAX_READ_BYTES) {
        const len = Math.min(TAIL_CHUNK_BYTES, pos);
        const start = pos - len;
        const chunk = Buffer.allocUnsafe(len);
        const read = readSync(fd, chunk, 0, len, start);
        if (read <= 0) break;
        const slice = read === len ? chunk : chunk.subarray(0, read);
        for (let i = 0; i < slice.length; i++) if (slice[i] === 0x0a) newlines++;
        buf = Buffer.concat([slice, buf]);
        pos = start;
      }
      const text = buf.toString("utf8");
      let lines: string[];
      if (pos > 0) {
        // the backwards buffer may start mid-line: drop that first fragment
        const firstNl = text.indexOf("\n");
        lines = firstNl >= 0 ? text.slice(firstNl + 1).split("\n") : [];
      } else {
        lines = text.split("\n");
      }
      return lines.filter(Boolean).slice(-count).map((l) => {
        try { return JSON.parse(l) as Record<string, unknown>; } catch { return { raw: l }; }
      });
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
    }
  }
}
