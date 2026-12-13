/**
 * Node configuration: `core/config.json` (DESIGN-V2 §12.2).
 *
 * Standard JSON, no comments (D20). A missing key equals its default; rao
 * writes every key when it creates the file so it can be edited by hand.
 * A file that fails to parse or validate stops the core — with the file name,
 * line and column — instead of silently falling back to defaults. Unknown
 * keys are rejected too: they are almost always a typo.
 */
import { hostname } from "node:os";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { LIMITS } from "../protocol.js";
import { FileError, parseJsonStrict, writeFileAtomic } from "./jsonfile.js";
import { statePaths } from "./paths.js";

export const NODE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

const Role = z.enum(["execute", "initiate", "admin"]);
const Port = z.number().int().min(0).max(65535);

/** a config section: absent = every key at its default (independent of how the
 *  installed zod treats `.default()` on objects) */
const section = <T extends z.ZodTypeAny>(schema: T): z.ZodEffects<T> =>
  z.preprocess((v) => v ?? {}, schema);

const Shape = z
  .object({
    node: section(z
      .object({
        /** nodeId on the server; the host name until the first join */
        name: z.string().regex(NODE_ID_PATTERN, "letters, digits, '.', '_', '-' (max 64)").optional(),
        /** self-reported; the server's enrollment record is authoritative */
        roles: z.array(Role).default(["initiate"]),
      })
      .strict()),
    server: section(z
      .object({
        /** "host:port" of the rao server; null = this node is not joined */
        url: z.string().min(1).nullable().default(null),
      })
      .strict()),
    executor: section(z
      .object({
        /** workspace allow-list: a guard against mis-dispatch, NOT a sandbox */
        workspace: section(z
          .object({
            allow: z.array(z.string()).default([]),
            /** used when the goal names no workspace; empty = reject (GOAL_INVALID) */
            default: z.string().default(""),
          })
          .strict()),
        /** "*" or a list of nodeIds allowed to dispatch here; [] = nobody */
        initiators: z.union([z.literal("*"), z.array(z.string())]).default("*"),
        agents: z.array(z.enum(["builtin", "claude"])).default(["builtin"]),
        claudeAutoApprove: z.boolean().default(false),
        ensureWorkspace: z.boolean().default(false),
        maxConcurrentGoals: z.number().int().min(0).default(2),
        /** overrides on top of the tool environment snapshot (core/env.json) */
        env: z.record(z.string()).default({}),
      })
      .strict()),
    core: section(z
      .object({
        /** 0 = any free port (tests); the bound port lands in runtime.json */
        localPort: Port.default(LIMITS.localApiPort),
        mcpPort: Port.default(LIMITS.mcpHttpPort),
        /** CLI commands may auto-start a core when none is running */
        autoStart: z.boolean().default(true),
        /** "service" once `rao service install` registered one */
        managedBy: z.enum(["none", "service"]).default("none"),
        drainTimeoutSec: z.number().int().min(0).default(60),
      })
      .strict()),
    legacy: section(z
      .object({
        /** v1 → v2 transition, P1 only — gone with the SSH transport in P2.
         *  Absolute path of a v1 `config/devices.json` holding the SSH
         *  devices and the transportMode / rdaDir settings. */
        devicesJson: z.string().min(1).nullable().default(null),
      })
      .strict()),
  })
  .strict();

// fixed key order, so a file written from a partial config reads the same
// as one written from a complete one
export const CoreConfigSchema = Shape.transform((cfg) => ({
  ...cfg,
  node: { name: cfg.node.name ?? defaultNodeId(), roles: cfg.node.roles },
}));

export type CoreConfig = z.infer<typeof CoreConfigSchema>;

/** the nodeId a fresh install starts with: the machine's host name */
export function defaultNodeId(): string {
  const h = hostname().toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 64);
  return NODE_ID_PATTERN.test(h) && h ? h : "rao-node";
}

export function defaultConfig(): CoreConfig {
  return {
    node: { name: defaultNodeId(), roles: ["initiate"] },
    server: { url: null },
    executor: {
      workspace: { allow: [], default: "" },
      initiators: "*",
      agents: ["builtin"],
      claudeAutoApprove: false,
      ensureWorkspace: false,
      maxConcurrentGoals: 2,
      env: {},
    },
    core: {
      localPort: LIMITS.localApiPort,
      mcpPort: LIMITS.mcpHttpPort,
      autoStart: true,
      managedBy: "none",
      drainTimeoutSec: 60,
    },
    legacy: { devicesJson: null },
  };
}

/** one zod issue as "key.path: what is wrong" — an unknown key is named by
 *  its full path (`node.typo`), whichever way the installed zod reports it */
function describeIssue(i: z.ZodIssue): string {
  const path = i.path.join(".");
  const unknown = /^Unrecognized key\(s\) in object: (.+)$/.exec(i.message);
  if (unknown?.[1]) {
    const keys = unknown[1]
      .split(/,\s*/)
      .map((k) => `${path}${path ? "." : ""}${k.replace(/'/g, "")}`);
    return `${keys.join(", ")}: unknown key`;
  }
  return path ? `${path}: ${i.message}` : i.message;
}

/** validate a plain object; every problem is reported with its key path */
export function parseConfig(raw: unknown, path: string = "<config>"): CoreConfig {
  const r = CoreConfigSchema.safeParse(raw);
  if (r.success) return r.data;
  const issues = r.error.issues.map(describeIssue).join("; ");
  throw new FileError(`${path}: invalid config — ${issues}`, path);
}

export function serializeConfig(cfg: CoreConfig): string {
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

/** Load the config, creating it with every key at its default when absent. */
export async function loadConfig(path: string = statePaths().config): Promise<CoreConfig> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const cfg = defaultConfig();
    await writeFileAtomic(path, serializeConfig(cfg));
    return cfg;
  }
  return parseConfig(parseJsonStrict(text, path), path);
}

export async function saveConfig(
  cfg: CoreConfig,
  path: string = statePaths().config,
): Promise<void> {
  await writeFileAtomic(path, serializeConfig(cfg));
}
