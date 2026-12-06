import {
  HandoffSignal,
  type AgentDefinition,
  type HandoffTarget,
  type JsonObject,
  type ToolDefinition,
} from "../contracts/index.js";

function toolName(agentId: string): string {
  return `transfer_to_${agentId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 48)}`;
}

/**
 * Generate a model-facing handoff tool for one target.
 *
 * The tool throws HandoffSignal, which the tool loop converts into a Handoff
 * outcome. It never returns a normal tool result.
 */
export function createHandoffTool(target: HandoffTarget): ToolDefinition {
  return {
    name: toolName(target.agentId),
    source: "handoff",
    risk: "write",
    displayName: `Transfer to ${target.agentId}`,
    description:
      target.description +
      (target.when ? ` Use when: ${target.when}.` : " Transfer the conversation to this specialist."),
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why this specialist should take over." },
      },
      additionalProperties: false,
    },
    execute: async (args: JsonObject, ctx) => {
      const reason = typeof args.reason === "string" ? args.reason : undefined;
      const request = {
        fromSessionId: ctx.runId,
        toAgentId: target.agentId,
        ...(target.version !== undefined ? { version: target.version } : {}),
        ...(reason !== undefined ? { reason } : {}),
        context: target.context ?? { mode: "all" as const },
        ...(target.returnToParent !== undefined
          ? { returnToParent: target.returnToParent }
          : {}),
      };
      if (ctx.requestHandoff) {
        await ctx.requestHandoff(request);
      }
      throw new HandoffSignal(request);
    },
  };
}

export function handoffTools(targets: readonly HandoffTarget[] | undefined): ToolDefinition[] {
  return (targets ?? []).map(createHandoffTool);
}

export function withHandoffTools(agent: AgentDefinition): AgentDefinition {
  const generated = handoffTools(agent.handoffs);
  if (generated.length === 0) return agent;
  const existing = new Set((agent.tools ?? []).map((tool) => tool.name));
  return {
    ...agent,
    tools: [...(agent.tools ?? []), ...generated.filter((tool) => !existing.has(tool.name))],
  };
}
