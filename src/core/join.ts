/**
 * Join bundles (DESIGN-V2 §7): an out-of-band trust anchor.
 *
 * Noise_IK needs the responder's static public key BEFORE the first packet;
 * handed over the network it could be swapped by a man in the middle. A
 * bundle carries it out of band (the admin copies text from the server):
 *
 *   rao-join://<base64url(JSON)>    {v:2, srv, pub, fp, tok, nid, roles, exp}
 *
 * `fp` is derived from `pub` — it is in the bundle so a human can compare
 * it with the server's; the handshake is what actually checks `pub`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { ErrorCode, RaoError } from "../protocol.js";
import { NODE_ID_PATTERN } from "./config.js";

export const JOIN_PREFIX = "rao-join://";
export const ROLES = ["execute", "initiate", "admin"] as const;
export type NodeRole = (typeof ROLES)[number];
export const RoleSchema = z.enum(ROLES);

/** rao-fp:XXXX-XXXX-XXXX-XXXX, derived from the 32-byte public key */
export function fingerprintOf(pub: string | Buffer): string {
  const raw = typeof pub === "string" ? Buffer.from(pub, "base64") : pub;
  const hex = createHash("sha256").update(raw).digest("hex").toUpperCase().slice(0, 16);
  return `rao-fp:${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

export const JoinBundleSchema = z
  .object({
    v: z.literal(2),
    srv: z.string().min(3).regex(/^[^\s:]+:\d{1,5}$/, "host:port"),
    pub: z.string().min(1),
    fp: z.string().regex(/^rao-fp:[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/),
    tok: z.string().min(16),
    nid: z.string().regex(NODE_ID_PATTERN, "nodeId"),
    roles: z.array(RoleSchema).min(1),
    /** unix seconds */
    exp: z.number().int().positive(),
  })
  .strict();
export type JoinBundle = z.infer<typeof JoinBundleSchema>;

function invalid(msg: string): RaoError {
  return new RaoError(ErrorCode.JoinBundleInvalid, msg);
}

/** parse `rao-join://…` text into a bundle; every failure is JOIN_BUNDLE_INVALID */
export function parseJoinBundle(text: string): JoinBundle {
  const raw = String(text ?? "").trim();
  if (!raw.startsWith(JOIN_PREFIX)) {
    throw invalid(`not a join bundle (must start with ${JOIN_PREFIX})`);
  }
  const body = raw.slice(JOIN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) throw invalid("bundle payload is not base64url");
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw invalid("bundle payload is not JSON");
  }
  const r = JoinBundleSchema.safeParse(json);
  if (!r.success) {
    throw invalid(`invalid bundle — ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const b = r.data;
  const pub = Buffer.from(b.pub, "base64");
  if (pub.length !== 32) throw invalid("invalid bundle — pub must be a 32-byte X25519 key");
  // the fingerprint is derived: a bundle whose fp does not match its key was
  // edited, and the human comparison it exists for would be meaningless
  const want = fingerprintOf(pub);
  if (b.fp !== want) throw invalid(`invalid bundle — fingerprint does not match the key (expected ${want})`);
  if (new Set(b.roles).size !== b.roles.length) throw invalid("invalid bundle — duplicate roles");
  return b;
}

export function encodeJoinBundle(b: JoinBundle): string {
  return JOIN_PREFIX + Buffer.from(JSON.stringify(b), "utf8").toString("base64url");
}

/** a bundle is expired (checked client-side before dialling; the server
 *  checks again and answers JOIN_TOKEN_EXPIRED) */
export function isExpired(b: JoinBundle, nowMs = Date.now()): boolean {
  return b.exp * 1000 <= nowMs;
}
