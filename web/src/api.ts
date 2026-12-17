/** Local API client + token handling (DESIGN-V2 §10.2). */
const TOKEN_KEY = "rao_token";

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
    this.name = "ApiError";
  }
}

/** `rao ui` opens `#token=<local API token>`: the fragment never reaches
 *  the server, logs or Referer. Move it to sessionStorage and drop it from
 *  the address bar so it does not linger in history or screenshots. */
export function initToken(): string | null {
  let token: string | null = null;
  try {
    const m = /(?:^|[#&])token=([A-Za-z0-9._~-]+)/.exec(window.location.hash);
    if (m && m[1]) {
      token = m[1];
      sessionStorage.setItem(TOKEN_KEY, token);
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  } catch { /* no storage / no history (jsdom) */ }
  return token ?? getToken();
}

export function getToken(): string | null {
  try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; }
}

export function setToken(token: string): void {
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* ignore */ }
}

export function clearToken(): void {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

interface ApiOpts {
  method?: string;
  body?: unknown;
}

export async function api<T = unknown>(path: string, opts: ApiOpts = {}): Promise<T> {
  const token = getToken() ?? "";
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-rao-client": "ui",
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let body: { ok?: boolean; data?: unknown; error?: { code?: string; message?: string; retryable?: boolean } } | null = null;
  try { body = await res.json(); } catch { body = null; }
  if (!body || body.ok !== true) {
    const err = body?.error;
    throw new ApiError(err?.code ?? `HTTP_${res.status}`, err?.message ?? `HTTP ${res.status}`, err?.retryable === true);
  }
  return body.data as T;
}

export interface SseEntry {
  event: string;
  data: unknown;
}

/** Subscribe to a goal's event stream with fetch (the token travels in the
 *  Authorization header, never in the URL). Resolves when the stream ends. */
export async function streamGoal(
  goalId: string,
  onEntry: (e: SseEntry) => void,
  signal: AbortSignal,
): Promise<void> {
  const token = getToken() ?? "";
  const res = await fetch(`/api/goals/${encodeURIComponent(goalId)}/events`, {
    headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    signal,
  });
  if (!res.ok || !res.body) throw new ApiError(`HTTP_${res.status}`, `event stream failed (${res.status})`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let event = "message";
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event: ")) event = line.slice(7);
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      if (!data) continue;
      try { onEntry({ event, data: JSON.parse(data) }); } catch { /* ignore malformed */ }
    }
  }
}
