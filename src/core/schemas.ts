/**
 * Input schemas shared by the two front ends of the core — the local API
 * and the MCP tools — so both accept exactly the same requests and the
 * fingerprint of an operationId does not depend on which one took it.
 *
 * The same shapes as the v1 tools (their signatures do not change in v2).
 * Unknown keys are stripped, as zod does by default and as the v1 MCP
 * schemas did.
 */
import { z } from "zod";
import { LIMITS } from "../protocol.js";

export const GoalInputSchema = z.object({
  objective: z.string().min(1).max(LIMITS.objectiveMax),
  workspace: z.string().optional(),
  agent: z.enum(["builtin", "claude"]).default("builtin"),
  ensureWorkspace: z
    .object({
      repoUrl: z.string().min(1),
      path: z.string(),
      branch: z.string().optional(),
    })
    .optional(),
  constraints: z
    .object({
      maxSteps: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
      stepTimeoutMs: z.number().int().positive().optional(),
      eventSilenceMs: z.number().int().positive().optional(),
      forbidden: z.array(z.string()).optional(),
      claudeAutoApprove: z.boolean().optional(),
    })
    .optional(),
  plan: z
    .object({
      planner: z.literal("main-agent").default("main-agent"),
      steps: z.array(z.record(z.unknown())).min(1),
    })
    .optional(),
  reporting: z.object({ finalArtifacts: z.boolean().optional() }).optional(),
});
export type GoalInput = z.infer<typeof GoalInputSchema>;

export const DispatchInputSchema = z.object({
  deviceIds: z.array(z.string().min(1)).min(1).max(LIMITS.dispatchBatch),
  goal: GoalInputSchema,
});

export const SteerInputSchema = z.object({
  goalId: z.string().min(1),
  message: z.string().optional(),
  askId: z.string().optional(),
  answer: z.union([z.record(z.unknown()), z.string(), z.number(), z.boolean()]).optional(),
});

export const CancelInputSchema = z.object({
  goalId: z.string().min(1),
  reason: z.string().optional(),
});

export const DAG_POLICIES = ["success", "lenient"] as const;

export const DagInputSchema = z.object({
  nodes: z
    .array(z.object({
      key: z.string().min(1),
      deviceId: z.string().min(1),
      goal: z.record(z.unknown()),
    }))
    .min(1),
  edges: z.array(z.tuple([z.string(), z.string()])),
  policy: z.enum(DAG_POLICIES).optional(),
});

export const DagStatusInputSchema = z.object({
  dagId: z.string().min(1),
});

export const CollectInputSchema = z.object({
  goalIds: z.array(z.string().min(1)).min(1),
  /** total budget for the whole call; default LIMITS.collectDefaultWaitMs */
  timeoutMs: z.number().int().positive().optional(),
});

export const ReportsInputSchema = z.object({
  action: z.enum(["list", "get", "diff"]).optional(),
  file: z.string().optional(),
  fileB: z.string().optional(),
});
