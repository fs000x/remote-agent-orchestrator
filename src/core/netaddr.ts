/**
 * Loopback address predicate shared by the local API's admin paths and the
 * server's local-admin connection. IPv4-mapped IPv6 peers (::ffff:127.0.0.1)
 * count as loopback.
 */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}
