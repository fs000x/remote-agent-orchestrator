/**
 * Line framing with a size limit for TCP listeners (JSON Lines).
 *
 * readline's `createInterface` buffers a line of any length, so a client can
 * grow the server's memory without ever sending a newline — before it has
 * authenticated. This reader does the same job with a per-line byte budget.
 *
 * Decoding goes through StringDecoder so a multi-byte UTF-8 sequence split
 * across TCP segments is not corrupted (a bare chunk.toString() would turn
 * the halves into U+FFFD and the JSON line would no longer parse).
 */
import { StringDecoder } from "node:string_decoder";
import type { Socket } from "node:net";

/**
 * @param sock           socket to read (attaches a "data" listener)
 * @param limitBytes     current per-line budget; re-read on every chunk so the
 *                       caller can raise it once the peer has authenticated
 * @param onLine         one call per line, without the terminator
 * @param onOverflow     a line (or an unfinished line) exceeded the budget;
 *                       the caller is expected to close the socket
 */
export function attachLineReader(
  sock: Socket,
  limitBytes: () => number,
  onLine: (line: string) => void,
  onOverflow: () => void,
): void {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  /** bytes received that are not yet terminated by a newline */
  let pending = 0;
  let overflowed = false;

  const overflow = (): void => {
    if (overflowed) return;
    // Nothing buffered will ever be parsed: release it now instead of waiting
    // for the caller to close the socket.
    overflowed = true;
    buf = "";
    pending = 0;
    onOverflow();
  };

  const drain = (): void => {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const lineBytes = Buffer.byteLength(line, "utf8");
      pending -= lineBytes + 1;
      // A completed line is checked on its own length: when the newline arrives
      // in the same chunk as the rest of the line there is never an "unfinished"
      // part to catch it.
      if (lineBytes > limitBytes()) {
        overflow();
        return;
      }
      onLine(line);
      if (overflowed || sock.destroyed) return; // the handler closed the link
    }
    if (pending > limitBytes()) overflow();
  };

  // After an overflow the rest of the oversized line keeps arriving until the
  // socket is gone; it must not be buffered again.
  sock.on("data", (chunk: Buffer) => {
    if (overflowed || sock.destroyed) return;
    pending += chunk.length;
    buf += decoder.write(chunk);
    drain();
  });
  sock.on("end", () => {
    if (overflowed) return;
    // final line without a newline (rare, but a half-closing client can do it)
    const rest = buf + decoder.end();
    buf = "";
    pending = 0;
    if (rest.trim() && !sock.destroyed) onLine(rest);
  });
}
