import {
  BudgetExceededError,
  RunCancelledError,
  type JsonObject,
  type RunCounters,
  type RunIdentity,
  type RunLimits,
  type ToolDefinition,
} from "../contracts/index.js";

export interface ToolAuthorizationDecision {
  authorized: boolean;
  missingGrants: string[];
  reason?: string;
}

export function authorizeTool(
  tool: ToolDefinition,
  identity: RunIdentity,
): ToolAuthorizationDecision {
  const required = tool.requiredGrants ?? [];
  if (required.length === 0) {
    return { authorized: true, missingGrants: [] };
  }
  const held = new Set(identity.grants);
  if (held.has("*")) {
    return { authorized: true, missingGrants: [] };
  }
  const missing = required.filter((g) => !held.has(g));
  if (missing.length > 0) {
    return {
      authorized: false,
      missingGrants: missing,
      reason: `Principal "${identity.principalId}" lacks required grants [${missing.join(", ")}] for tool "${tool.name}"`,
    };
  }
  return { authorized: true, missingGrants: [] };
}

export function filterAuthorizedTools(
  tools: readonly ToolDefinition[],
  identity: RunIdentity,
): ToolDefinition[] {
  return tools.filter((tool) => authorizeTool(tool, identity).authorized);
}

export function shouldRequireApproval(
  tool: ToolDefinition,
  args: JsonObject,
  identity: RunIdentity,
): boolean {
  if (typeof tool.requiresApproval === "function") {
    return tool.requiresApproval(args, identity);
  }
  return tool.requiresApproval === true;
}

export function checkPreTurnBudgets(
  counters: RunCounters,
  limits: RunLimits | undefined,
  nextTurn: number,
): void {
  if (!limits) return;
  if (limits.maxTurns !== undefined && nextTurn > limits.maxTurns) {
    throw new BudgetExceededError(`maxTurns (${limits.maxTurns}) exceeded at turn ${nextTurn}`, {
      limit: "maxTurns",
      max: limits.maxTurns,
      actual: nextTurn,
    });
  }
  checkAccumulatedBudgets(counters, limits);
}

export function checkAccumulatedBudgets(
  counters: RunCounters,
  limits: RunLimits | undefined,
): void {
  if (!limits) return;
  if (limits.maxInputTokens !== undefined && counters.inputTokens > limits.maxInputTokens) {
    throw new BudgetExceededError(
      `maxInputTokens (${limits.maxInputTokens}) exceeded (${counters.inputTokens})`,
      { limit: "maxInputTokens", max: limits.maxInputTokens, actual: counters.inputTokens },
    );
  }
  if (limits.maxOutputTokens !== undefined && counters.outputTokens > limits.maxOutputTokens) {
    throw new BudgetExceededError(
      `maxOutputTokens (${limits.maxOutputTokens}) exceeded (${counters.outputTokens})`,
      { limit: "maxOutputTokens", max: limits.maxOutputTokens, actual: counters.outputTokens },
    );
  }
  if (limits.maxTotalTokens !== undefined && counters.totalTokens > limits.maxTotalTokens) {
    throw new BudgetExceededError(
      `maxTotalTokens (${limits.maxTotalTokens}) exceeded (${counters.totalTokens})`,
      { limit: "maxTotalTokens", max: limits.maxTotalTokens, actual: counters.totalTokens },
    );
  }
  if (limits.maxCostUsd !== undefined && counters.costUsd > limits.maxCostUsd) {
    throw new BudgetExceededError(
      `maxCostUsd (${limits.maxCostUsd}) exceeded (${counters.costUsd})`,
      { limit: "maxCostUsd", max: limits.maxCostUsd, actual: counters.costUsd },
    );
  }
}

export function checkToolCallBudget(counters: RunCounters, limits: RunLimits | undefined): void {
  if (!limits || limits.maxToolCalls === undefined) return;
  if (counters.toolCalls + 1 > limits.maxToolCalls) {
    throw new BudgetExceededError(`maxToolCalls (${limits.maxToolCalls}) exceeded`, {
      limit: "maxToolCalls",
      max: limits.maxToolCalls,
      actual: counters.toolCalls + 1,
    });
  }
}

export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const reason =
      typeof signal.reason === "string" && signal.reason.length > 0
        ? signal.reason
        : "Run aborted via AbortSignal";
    throw new RunCancelledError(reason);
  }
}
