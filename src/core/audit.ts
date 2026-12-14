/**
 * Audit log of the rao server (DESIGN-V2 §14.3): JSON Lines, rotated at
 * 10 MB keeping 5 copies. Never holds tokens, keys or goal bodies — the
 * callers pass ids, names and reasons only, and the redactor scrubs the
 * remaining shapes (Bearer, join bundles) as a last line of defence.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Redactor } from "./jsonfile.js";

const MAX_BYTES = 10 * 1024 * 1024;
const KEEP = 5;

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

  /** the last n entries (parsed objects when possible), read from the file */
  tail(n: number): Array<Record<string, unknown>> {
    if (!this.file || !existsSync(this.file)) return [];
    const count = Math.max(1, Math.min(1000, Math.floor(n) || 50));
    const lines = readFileSync(this.file, "utf8").split("\n").filter(Boolean).slice(-count);
    return lines.map((l) => {
      try { return JSON.parse(l) as Record<string, unknown>; } catch { return { raw: l }; }
    });
  }
}
