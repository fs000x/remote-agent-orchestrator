/**
 * Request guards shared by the two loopback listeners of the core: the local
 * API (9730) and MCP over HTTP (9731).
 *
 * Both are reachable from every browser on the machine, so a page the user
 * happens to have open is the attacker these checks have in mind:
 *
 *  Host    — must be a loopback name. A DNS name that resolves to 127.0.0.1
 *            (DNS rebinding) would otherwise make the core answer to
 *            `http://evil.example:9730` as if it were that site's backend.
 *  Origin  — when a browser sends one, it must be the local UI's own origin.
 *            CLI clients send none.
 *  Body    — JSON, bounded (LIMITS.httpBodyMax).
 *
 * The SDK's own DNS-rebinding options are deprecated, hence our own checks.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ErrorCode, RaoError, type ErrorCodeValue } from "../protocol.js";

/** Host header → error, or null when it names this machine's loopback */
export function checkHost(req: IncomingMessage): RaoError | null {
  const host = String(req.headers.host ?? "").toLowerCase();
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d*)?$/.exec(host);
  const name = m?.[1];
  if (name === "127.0.0.1" || name === "localhost" || name === "[::1]") return null;
  return new RaoError(
    ErrorCode.OriginRejected,
    "Host must be a loopback name (127.0.0.1, localhost or [::1])",
  );
}

/** the origins a browser on this machine may call the core from: the local
 *  UI, which the core itself serves on its API port */
export function uiOrigins(port: number): string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
}

/** Origin / Sec-Fetch-Site → error, or null */
export function checkOrigin(req: IncomingMessage, allowedOrigins: string[]): RaoError | null {
  const origin = req.headers.origin;
  if (origin !== undefined && !allowedOrigins.includes(String(origin).toLowerCase())) {
    return new RaoError(
      ErrorCode.OriginRejected,
      `Origin ${String(origin).slice(0, 100)} is not the local UI`,
    );
  }
  // browsers always send it; "cross-site" means another site's page asked
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite !== undefined && String(fetchSite).toLowerCase() === "cross-site") {
    return new RaoError(ErrorCode.OriginRejected, "cross-site request refused");
  }
  return null;
}

/** the token of `Authorization: Bearer <token>`, or null */
export function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1]! : null;
}

/** Read a JSON request body. Rejects with FRAME_TOO_LARGE past `maxBytes`
 *  and INVALID_MESSAGE when it is not JSON. An empty body is `{}`. */
export function readJsonBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        // keep draining: destroying now would drop the 413 on the client
        over = true;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (over) {
        reject(new RaoError(ErrorCode.FrameTooLarge, `request body exceeds ${maxBytes} bytes`));
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new RaoError(ErrorCode.InvalidMessage, "request body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(data)),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(data);
}

/** any thrown value as the `error` half of the envelope */
export function errorOf(err: unknown): {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
} {
  if (err instanceof RaoError) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      ...(err.details ? { details: err.details } : {}),
    };
  }
  // zod: an input that does not match the schema
  const issues = (err as { issues?: Array<{ path: PropertyKey[]; message: string }> })?.issues;
  if (Array.isArray(issues)) {
    return {
      code: ErrorCode.InvalidMessage,
      message: `invalid input — ${issues
        .map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`)
        .join("; ")}`,
      retryable: false,
      details: { issues: issues.map((i) => ({ path: i.path.join("."), message: i.message })) },
    };
  }
  const file = err as { name?: string; path?: string; line?: number; column?: number };
  if (file?.name === "FileError") {
    return { code: ErrorCode.InvalidMessage, message: String((err as Error).message), retryable: false };
  }
  return {
    code: ErrorCode.InternalError,
    message: String((err as Error)?.message ?? err),
    retryable: false,
  };
}

const STATUS: Partial<Record<ErrorCodeValue, number>> = {
  [ErrorCode.InvalidMessage]: 400,
  [ErrorCode.GoalInvalid]: 400,
  [ErrorCode.OperationIdConflict]: 409,
  [ErrorCode.AuthRequired]: 401,
  [ErrorCode.AuthInvalid]: 401,
  [ErrorCode.LocalTokenInvalid]: 401,
  [ErrorCode.OriginRejected]: 403,
  [ErrorCode.RoleDenied]: 403,
  [ErrorCode.InitiatorDenied]: 403,
  [ErrorCode.AgentBackendDenied]: 403,
  [ErrorCode.EnsureWorkspaceDenied]: 403,
  [ErrorCode.WorkspaceDenied]: 403,
  [ErrorCode.NodeRevoked]: 403,
  [ErrorCode.WorkspaceNotFound]: 404,
  [ErrorCode.GoalNotFound]: 404,
  [ErrorCode.DeviceNotFound]: 404,
  [ErrorCode.MethodNotFound]: 405,
  [ErrorCode.JoinBundleInvalid]: 400,
  [ErrorCode.JoinTokenExpired]: 400,
  [ErrorCode.JoinTokenUsed]: 409,
  [ErrorCode.IdentityMismatch]: 409,
  [ErrorCode.LinkVersionUnsupported]: 400,
  [ErrorCode.GoalConflict]: 409,
  [ErrorCode.ExecutorRestarted]: 409,
  [ErrorCode.TargetNotExecutor]: 400,
  [ErrorCode.HopBudgetExceeded]: 400,
  [ErrorCode.NodeOffline]: 503,
  [ErrorCode.HostOffline]: 503,
  [ErrorCode.TransportLost]: 502,
  [ErrorCode.ConnectionFailed]: 502,
  [ErrorCode.RateLimited]: 429,
  [ErrorCode.FrameTooLarge]: 413,
  [ErrorCode.CoreDraining]: 503,
};

export function statusFor(code: string): number {
  return STATUS[code as ErrorCodeValue] ?? 500;
}
