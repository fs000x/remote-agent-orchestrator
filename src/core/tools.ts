/**
 * The 9 MCP tools, on CoreService.
 *
 * Names, descriptions, input schemas and result shapes are those of the v1
 * tools (DESIGN-V2 §9.2: "现有 9 个，签名不变"). What changed is underneath:
 * they no longer each build an orchestrator and a link of their own, they
 * call the one core of this machine — so every MCP client sees the same
 * goals and shares one operationId ledger.
 *
 * Errors stay in the result payload ({error, code, retryable}), as in v1:
 * the model reads them, they are not transport failures.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ErrorCode, LIMITS, RaoError } from "../protocol.js";
import type { GoalOrigin } from "../orchestrator.js";
import { errorOf } from "./httpguard.js";
import {
  CancelInputSchema, CollectInputSchema, DagInputSchema, DagStatusInputSchema,
  DispatchInputSchema, ReportsInputSchema, SteerInputSchema,
} from "./schemas.js";
import type { CoreService } from "./service.js";

/** single list used by tests to keep SKILL.md in sync with the registered tools */
export const MCP_TOOL_NAMES = [
  "devices_list",
  "remote_dispatch",
  "remote_status",
  "remote_steer",
  "remote_cancel",
  "remote_collect",
  "remote_dispatch_dag",
  "remote_dag_status",
  "remote_reports",
] as const;

type ToolResult = { content: Array<{ type: "text"; text: string }> };

function jsonOk(payload: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 1) }] };
}

function jsonErr(err: unknown): ToolResult {
  // the v1 shape: `error` carries the message, the code sits next to it
  const e = errorOf(err);
  return {
    content: [{
      type: "text",
      text: JSON.stringify(
        { error: e.message, code: e.code, retryable: e.retryable, ...(e.details ? { details: e.details } : {}) },
        null,
        1,
      ),
    }],
  };
}

export interface ToolContext {
  /** who is calling: the MCP client's name and its session (DESIGN-V2 §9.3) */
  origin: () => GoalOrigin;
}

/** `deviceIds` of every tool are nodeIds */
export function registerTools(server: McpServer, service: CoreService, ctx: ToolContext): void {
  const run = async (fn: () => Promise<unknown>): Promise<ToolResult> => {
    try {
      return jsonOk(await fn());
    } catch (err) {
      return jsonErr(err);
    }
  };

  server.registerTool(
    "devices_list",
    {
      description: "List the devices this node can dispatch to, with online status and an honest execution matrix.",
      inputSchema: {},
    },
    async () => run(async () => ({ devices: await service.listDevices() })),
  );

  server.registerTool(
    "remote_dispatch",
    {
      description:
        "Dispatch one goal to N devices in parallel. " +
        "goal: {objective, workspace?, agent? (builtin|claude), constraints?, plan?, ensureWorkspace?}. " +
        "plan is REQUIRED for agent=builtin (recon→ask flow otherwise); agent='claude' must NOT carry a plan. " +
        "Returns immediately with per-device goalIds (state may still be queued). " +
        "IDEMPOTENCY: reuse the SAME operationId when retrying this exact dispatch; " +
        "a different operationId re-executes; the same key with changed parameters is rejected.",
      inputSchema: {
        operationId: z.string().min(1).describe(
          "idempotency key; generate a fresh UUID per logical dispatch, reuse on retry"),
        ...DispatchInputSchema.shape,
      },
    },
    async ({ operationId, deviceIds, goal }) =>
      run(() => service.dispatch(operationId, { deviceIds, goal }, ctx.origin())),
  );

  server.registerTool(
    "remote_status",
    {
      description:
        "Status of one goal (goalId) or all goals of a device (deviceId). " +
        "Goals from an earlier core, or finished more than an hour ago, fall back to their persisted record.",
      inputSchema: {
        goalId: z.string().optional(),
        deviceId: z.string().optional(),
      },
    },
    async ({ goalId, deviceId }) => run(async () => {
      if (goalId) {
        try {
          return await service.status(goalId);
        } catch (err) {
          if (err instanceof RaoError && err.code === ErrorCode.GoalNotFound) {
            return { error: `no such goalId: ${goalId}` };
          }
          throw err;
        }
      }
      if (deviceId) {
        return { deviceId, goals: service.goalsForDevice(deviceId) };
      }      return { error: "provide goalId or deviceId" };
    }),
  );

  server.registerTool(
    "remote_steer",
    {
      description:
        "Steer a running goal: answer an ask (askId+answer) or send guidance " +
        "(message; directives: 'skip:<stepId>' / 'run:<command>').",
      inputSchema: {
        operationId: z.string().min(1).describe("idempotency key for this steer"),
        ...SteerInputSchema.shape,
      },
    },
    async ({ operationId, goalId, message, askId, answer }) =>
      run(async () => ({ goalId, ...(await service.steer(operationId, { goalId, message, askId, answer })) })),
  );

  server.registerTool(
    "remote_cancel",
    {
      description: "Cancel a running/queued goal. Terminal states are sticky — cancel after completion is a no-op.",
      inputSchema: {
        operationId: z.string().min(1).describe("idempotency key for this cancel"),
        ...CancelInputSchema.shape,
      },
    },
    async ({ operationId, goalId, reason }) =>
      run(async () => ({ goalId, ...(await service.cancel(operationId, { goalId, reason })) })),
  );

  server.registerTool(
    "remote_collect",
    {
      description:
        "Wait for goals to finish and return the aggregated cross-device report (persisted). " +
        `Waits at most timeoutMs (default ${Math.round(LIMITS.collectDefaultWaitMs / 1000)} s); a goal still ` +
        "running then is listed with status \"pending\" — call again. Pending is not a failure.",
      inputSchema: CollectInputSchema.shape,
    },
    async ({ goalIds, timeoutMs }) => run(() => service.collect({ goalIds, timeoutMs })),
  );

  server.registerTool(
    "remote_dispatch_dag",
    {
      description:
        "Dispatch a goal DAG across devices. nodes: [{key, deviceId, goal}]; " +
        "edges: [[fromKey, toKey]] — toKey starts only after fromKey satisfies " +
        "the policy ('success' default; 'lenient' also accepts partial). " +
        "Failed deps transitively skip downstream nodes. " +
        "IDEMPOTENCY: same operationId + same graph → same dagId.",
      inputSchema: {
        operationId: z.string().min(1).describe("idempotency key"),
        ...DagInputSchema.shape,
      },
    },
    async ({ operationId, nodes, edges, policy }) =>
      run(() => service.dispatchDag(operationId, { nodes, edges, policy }, ctx.origin())),
  );

  server.registerTool(
    "remote_dag_status",
    {
      description: "Status snapshot of a dispatched DAG (node states + goalIds).",
      inputSchema: DagStatusInputSchema.shape,
    },
    async ({ dagId }) => run(async () => {
      const snap = await service.orch.dagSnapshot(dagId);
      return snap ?? { error: `no such dagId: ${dagId}` };
    }),
  );

  server.registerTool(
    "remote_reports",
    {
      description:
        'Report history: action="list" (all saved reports), "get" (one report ' +
        'by filename), or "diff" (compare file vs fileB by goalId; includes regressions list).',
      inputSchema: ReportsInputSchema.shape,
    },
    async (input) => run(() => service.reports(input)),
  );
}
