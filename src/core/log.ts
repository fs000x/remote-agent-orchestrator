/**
 * Core logger: one line per event, to stderr when running in the foreground
 * and always to `core.log` (10 MB, 5 rotated copies).
 *
 * Everything passes through the redactor first: bearer tokens, join bundles
 * and every secret registered with `addSecret` never reach a log line.
 * The last lines are kept in memory for `/api/logs?tail=N`.
 */
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Redactor } from "./jsonfile.js";

export type LogLevel = "info" | "warn" | "error";

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const KEEP = 5;
const TAIL_LINES = 2000;
/** one event = one bounded line (the tail buffer keeps up to TAIL_LINES) */
const MAX_LINE_BYTES = 64 * 1024;

export class Logger {
  readonly redactor = new Redactor();
  private readonly tail: string[] = [];
  /** appends are serialized so lines keep their order */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly opts: {
      file?: string | null;
      stderr?: boolean;
    } = {},
  ) {}

  addSecret(secret: string | undefined | null): void {
    this.redactor.addSecret(secret);
  }

  log(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
    let line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [rao-core] ${this.redactor.text(msg)}`;
    if (fields && Object.keys(fields).length) {
      line += ` ${this.redactor.text(JSON.stringify(fields))}`;
    }
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      line = `${Buffer.from(line).subarray(0, MAX_LINE_BYTES).toString("utf8")} …[truncated]`;
    }
    this.tail.push(line);
    if (this.tail.length > TAIL_LINES) this.tail.shift();
    if (this.opts.stderr !== false) process.stderr.write(`${line}\n`);
    if (this.opts.file) this.chain = this.chain.then(() => this.append(line));
  }

  info(msg: string, fields?: Record<string, unknown>): void { this.log("info", msg, fields); }
  warn(msg: string, fields?: Record<string, unknown>): void { this.log("warn", msg, fields); }
  error(msg: string, fields?: Record<string, unknown>): void { this.log("error", msg, fields); }

  /** last n lines, already redacted */
  tailLines(n: number): string[] {
    return this.tail.slice(-Math.max(1, Math.min(n, TAIL_LINES)));
  }

  /** resolves once every line logged so far is on disk (called before exit) */
  flush(): Promise<void> {
    return this.chain;
  }

  private async append(line: string): Promise<void> {
    const file = this.opts.file!;
    try {
      await mkdir(dirname(file), { recursive: true });
      await this.rotateIfNeeded(file);
      await appendFile(file, `${line}\n`);
    } catch { /* logging must never take the process down */ }
  }

  private async rotateIfNeeded(file: string): Promise<void> {
    const size = (await stat(file).catch(() => null))?.size ?? 0;
    if (size < MAX_LOG_BYTES) return;
    for (let i = KEEP - 1; i >= 1; i--) {
      await rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => { /* absent */ });
    }
    await rename(file, `${file}.1`).catch(() => { /* next append retries */ });
  }
}
