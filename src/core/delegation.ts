import {
  TerminalRunError,
  type AgentDefinition,
  type AgentSessionPort,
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
  /** Opt-in session-backed execution; otherwise the legacy DelegationPort path is used. */
  sessionPort?: AgentSessionPort;
  parentSessionId?: string;
}

export function createDelegationTool(options: DelegationToolOptions): ToolDefinition {
  return {
    name: options.name,
    source: "delegation",
    risk: "write",
    displayName: options.name,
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
      if (options.sessionPort) {
        const prompt = typeof args.prompt === "string" ? args.prompt : "";
        const sessionId = options.parentSessionId ?? ctx.runId;
        const handle = await options.sessionPort.spawn({
          agentId: options.targetAgent.id,
          agent: options.targetAgent,
          mode: "task",
          task: {
            id: crypto.randomUUID(),
            sessionId,
            from: { sessionId, agentId: "parent", kind: "agent" },
            to: { sessionId, agentId: options.targetAgent.id, kind: "agent" },
            type: "task",
            content: prompt,
            createdAtMs: Date.now(),
          },
          context: { mode: "none" },
          parentSessionId: sessionId,
          identity: ctx.identity,
          ...(options.grants ? { grants: options.grants } : {}),
        });
        const outcome = await handle.wait({ for: "completion" });
        if ("status" in outcome && outcome.status === "Completed") {
          await handle.close();
          return {
            status: "Completed",
            childRunId: handle.descriptor.runId ?? handle.descriptor.sessionId,
            output: outcome.output,
            counters: outcome.counters as unknown as JsonObject,
          };
        }
        if ("status" in outcome && outcome.status === "Handoff") {
          return { status: "Handoff", childRunId: handle.descriptor.sessionId, toAgentId: outcome.toAgentId };
        }
        if ("status" in outcome && (outcome.status === "Paused" || outcome.status === "Waiting")) {
          return { status: outcome.status, sessionId: handle.descriptor.sessionId };
        }
        await handle.close();
        return { status: "Failed", childRunId: handle.descriptor.sessionId, error: "Task failed" };
      }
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
        pendingApprovals: outcome.pendingApprovals as unknown as JsonObject,
      };
    },
  };
}
