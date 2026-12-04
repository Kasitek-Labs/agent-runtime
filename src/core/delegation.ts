import {
  TerminalRunError,
  type AgentDefinition,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "../contracts/index.js";

export interface DelegationToolOptions {
  name: string;
  description: string;
  targetAgent: AgentDefinition;
  grants?: readonly string[];
  requiredGrants?: readonly string[];
}

export function createDelegationTool(options: DelegationToolOptions): ToolDefinition {
  return {
    name: options.name,
    description: options.description,
    requiredGrants: options.requiredGrants,
    inputSchema: {
      type: "object",
      required: ["prompt"],
      additionalProperties: false,
      properties: {
        prompt: { type: "string", minLength: 1, description: "Task prompt for the delegated sub-agent" },
      },
    },
    async execute(args: JsonObject, ctx): Promise<JsonValue> {
      if (!ctx.delegate) {
        throw new TerminalRunError(
          `Delegation tool "${options.name}" invoked without a parent DelegationPort in context`,
        );
      }
      const prompt = typeof args.prompt === "string" ? args.prompt : "";
      const outcome = await ctx.delegate.runChild({
        parentRunId: ctx.runId,
        parentTurn: ctx.turn,
        agent: options.targetAgent,
        input: { prompt },
        identity: {
          tenantId: ctx.identity.tenantId,
          principalId: ctx.identity.principalId,
          grants: options.grants ?? ctx.identity.grants,
        },
        signal: ctx.signal,
      });

      if (outcome.status === "Completed") {
        return {
          status: "Completed",
          childRunId: outcome.runId,
          output: outcome.output,
          counters: outcome.counters as unknown as JsonObject,
        };
      }
      if (outcome.status === "Failed") {
        return {
          status: "Failed",
          childRunId: outcome.runId,
          error: outcome.error,
        };
      }
      if (outcome.status === "Cancelled") {
        return {
          status: "Cancelled",
          childRunId: outcome.runId,
          reason: outcome.reason,
        };
      }
      if (outcome.status === "Paused") {
        return {
          status: "Paused",
          childRunId: outcome.runId,
          reason: outcome.reason,
          counters: outcome.counters as unknown as JsonObject,
        };
      }
      if (outcome.status === "Handoff") {
        return {
          status: "Handoff",
          childRunId: outcome.runId,
          toAgentId: outcome.toAgentId,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      return {
        status: "Waiting",
        childRunId: outcome.runId,
        pendingApproval: outcome.pendingApproval as unknown as JsonObject,
      };
    },
  };
}
