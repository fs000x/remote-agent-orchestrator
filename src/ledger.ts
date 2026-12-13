/**
 * operationId idempotency ledger (borrowed from ds-harness-remote).
 *
 * Semantics (documented in PRODUCT/DEPLOYMENT, normative):
 *  - same key + same params  -> same receipt (no re-execution)
 *  - same key + changed args -> rejected (params fingerprint mismatch)
 *  - `accepted` means queued, NOT completed.
 *
 * v2 (DESIGN-V2 §15.5): the core is a long-lived process, so receipts are
 * persisted to `state/ledger.json` and survive a core restart. They are kept
 * for 24 hours, at most 10 000 of them; after that a key is forgotten and its
 * receipt is `unknown` again. An `unknown` receipt is STILL NOT proof that an
 * earlier operation did not execute — verify via remote_status /
 * remote_collect instead of retrying with a new key. A retry with the SAME
 * key after expiry re-executes, exactly as it did when receipts were lost on
 * every process exit.
 *
 * The ledger stores only hashes, target identifiers and receipts —
 * never message bodies.
 */
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { writeFileAtomic } from "./core/jsonfile.js";
import { ErrorCode, LIMITS, RaoError } from "./protocol.js";

export type ReceiptStatus = "pending" | "accepted" | "rejected" | "unknown";

export interface Receipt {
  operationId: string;
  status: ReceiptStatus;
  /** domain-specific result fields (goalId, deviceId, ...) */
  result?: Record<string, unknown>;
  /** monotonic ms when the receipt was recorded */
  at: number;
}

interface LedgerEntry {
  fingerprint: string;
  receipt: Receipt;
  pending?: Promise<Receipt>;
}

export interface LedgerPersistOptions {
  /** state/ledger.json */
  path: string;
  maxEntries?: number;
  ttlMs?: number;
  /** a failed write never fails the operation; it is reported here */
  onPersistError?: (err: unknown) => void;
}

/** operations that mutate remote state and therefore require idempotency */
export const MUTATING_OPERATIONS = new Set([
  "remote_dispatch",
  "remote_steer",
  "remote_cancel",
  "remote_dispatch_dag",
]);

export function fingerprint(params: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(params, sortedReplacer))
    .digest("hex");
}

/** The one rejection the ledger has. Not retryable: the caller must either
 *  resend the ORIGINAL parameters or pick a fresh operationId. */
function conflict(operationId: string): RaoError {
  return new RaoError(
    ErrorCode.OperationIdConflict,
    `operationId ${operationId} was already used with different parameters (fingerprint mismatch); use a fresh operationId`,
  );
}

function sortedReplacer(_key: string, value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : 1,
      ),
    );
  }
  return value;
}

export class OperationLedger {
  private readonly ledger = new Map<string, LedgerEntry>();
  private readonly persist: LedgerPersistOptions | null;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private persistTimer: NodeJS.Timeout | null = null;
  private writes: Promise<void> = Promise.resolve();

  /** without options the ledger is in-memory only */
  constructor(persist?: LedgerPersistOptions) {
    this.persist = persist ?? null;
    this.maxEntries = persist?.maxEntries ?? Number.MAX_SAFE_INTEGER;
    this.ttlMs = persist?.ttlMs ?? Number.MAX_SAFE_INTEGER;
  }

  /** receipts recorded before this are forgotten */
  private expired(at: number, now: number): boolean {
    return now - at > this.ttlMs;
  }

  private live(operationId: string, now = Date.now()): LedgerEntry | undefined {
    const old = this.ledger.get(operationId);
    if (!old) return undefined;
    if (old.pending) return old;
    if (this.expired(old.receipt.at, now)) {
      this.ledger.delete(operationId); // forgotten: back to "unknown"
      return undefined;
    }
    return old;
  }

  /** Drop receipts past their TTL; returns how many were dropped. The core
   *  calls this on its cleanup interval. */
  sweep(now = Date.now()): number {
    let dropped = 0;
    for (const [id, e] of this.ledger) {
      if (e.pending) continue;
      if (this.expired(e.receipt.at, now)) {
        this.ledger.delete(id);
        dropped++;
      }
    }
    return dropped;
  }

  /** Returns the existing receipt when the fingerprint matches; throws
   *  RATE_LIMITED-style conflict when the same key is reused with different
   *  params. Returns undefined when the key is new (or was forgotten). */
  check(operationId: string, params: unknown): Receipt | undefined {
    const fp = fingerprint(params);
    const old = this.live(operationId);
    if (old) {
      if (old.fingerprint !== fp) throw conflict(operationId);
      return old.receipt;
    }
    return undefined;
  }

  record(
    operationId: string,
    params: unknown,
    receipt: Omit<Receipt, "operationId" | "at"> & { at?: number },
  ): Receipt {
    const full: Receipt = {
      operationId,
      status: receipt.status,
      result: receipt.result,
      at: receipt.at ?? Date.now(),
    };
    this.put(operationId, { fingerprint: fingerprint(params), receipt: full });
    return full;
  }

  private put(operationId: string, entry: LedgerEntry): void {
    // re-insert so Map order is age order (oldest first)
    this.ledger.delete(operationId);
    this.ledger.set(operationId, entry);
    this.trim();
    this.schedulePersist();
  }

  private trim(): void {
    while (this.ledger.size > this.maxEntries) {
      const oldest = this.ledger.keys().next().value;
      if (oldest === undefined) break;
      this.ledger.delete(oldest);
    }
  }

  /** Wrap an async mutation: dedupe + record, single in-flight per key.
   *  Callers receive the domain result fields merged at the top level
   *  (e.g. goalId/deviceId next to operationId/status/at). */
  async run<T extends Record<string, unknown> & { status: ReceiptStatus }>(
    operationId: string,
    params: unknown,
    fn: () => Promise<T>,
  ): Promise<T & { operationId: string; at: number }> {
    const fp = fingerprint(params);
    const old = this.live(operationId);
    if (old) {
      if (old.fingerprint !== fp) throw conflict(operationId);
      if (old.pending) {
        return (await old.pending) as unknown as T & {
          operationId: string;
          at: number;
        }; // join the in-flight op
      }
      const rec = old.receipt;
      return {
        ...(rec.result ?? {}),
        operationId: rec.operationId,
        status: rec.status,
        at: rec.at,
      } as unknown as T & { operationId: string; at: number };
    }

    const pending = (async () => {
      try {
        const r = await fn();
        const full: Receipt = {
          operationId,
          status: r.status,
          result: { ...r },
          at: Date.now(),
        };
        this.put(operationId, { fingerprint: fp, receipt: full });
        return { ...r, operationId, at: full.at } as T & {
          operationId: string;
          at: number;
        };
      } catch (err) {
        // nothing recorded on failure: a retry with the same key is allowed
        this.ledger.delete(operationId);
        throw err;
      }
    })();
    // in-flight entries are never persisted: a core that dies mid-operation
    // leaves the key unknown, and the client's retry decides what happens
    this.ledger.set(operationId, {
      fingerprint: fp,
      receipt: { operationId, status: "pending", at: Date.now() },
      pending,
    });
    return await pending;
  }

  /* -- persistence --------------------------------------------------------- */

  /** Read the receipts of the previous core. A missing file is a fresh
   *  start; an unreadable one is too (reported), since refusing to start
   *  over a cache of receipts would trade a duplicate for an outage. */
  async load(now = Date.now()): Promise<{ loaded: number; expired: number }> {
    if (!this.persist) return { loaded: 0, expired: 0 };
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.persist.path, "utf8"));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.persist.onPersistError?.(err);
      }
      return { loaded: 0, expired: 0 };
    }
    const entries = (raw as { entries?: unknown })?.entries;
    if (!Array.isArray(entries)) {
      this.persist.onPersistError?.(new Error(`${this.persist.path}: not a ledger file`));
      return { loaded: 0, expired: 0 };
    }
    let loaded = 0;
    let expired = 0;
    for (const e of entries as Array<Record<string, unknown>>) {
      if (typeof e?.operationId !== "string" || typeof e.fingerprint !== "string" ||
          typeof e.at !== "number" || typeof e.status !== "string") {
        continue; // one bad row must not cost the rest
      }
      if (this.expired(e.at, now)) {
        expired++;
        continue;
      }
      this.ledger.set(e.operationId, {
        fingerprint: e.fingerprint,
        receipt: {
          operationId: e.operationId,
          status: e.status as ReceiptStatus,
          result: (e.result as Record<string, unknown> | undefined) ?? {},
          at: e.at,
        },
      });
      loaded++;
    }
    this.trim();
    return { loaded, expired };
  }

  /** write at most this long after a change, so a burst of operations
   *  costs one write */
  private schedulePersist(): void {
    if (!this.persist || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.writeNow();
    }, 250);
    this.persistTimer.unref?.();
  }

  /** write now and wait for it (called before the core exits) */
  async flush(): Promise<void> {
    if (!this.persist) return;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    await this.writeNow();
  }

  private async writeNow(): Promise<void> {
    if (!this.persist) return;
    const body = JSON.stringify({
      v: 1,
      entries: [...this.ledger.values()]
        .filter((e) => !e.pending)
        .map((e) => ({
          operationId: e.receipt.operationId,
          fingerprint: e.fingerprint,
          status: e.receipt.status,
          result: e.receipt.result ?? {},
          at: e.receipt.at,
        })),
    });
    // chained: an older snapshot can never overwrite a newer one
    this.writes = this.writes.then(async () => {
      try {
        await writeFileAtomic(this.persist!.path, body);
      } catch (err) {
        this.persist!.onPersistError?.(err);
      }
    });
    await this.writes;
  }

  /** Forget every receipt (tests). The persisted file follows on the next write. */
  clear(): void {
    this.ledger.clear();
    this.schedulePersist();
  }
}

/** In-memory instance for the embedded stdio MCP server (v1 path). */
export const globalLedger = new OperationLedger();
