import {
  BudgetExceededError,
  PolicyViolationError,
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

export function narrowChildIdentity(
  parent: RunIdentity,
  requestedGrants?: readonly string[],
): RunIdentity {
  if (!requestedGrants) {
    return {
      tenantId: parent.tenantId,
      principalId: parent.principalId,
      grants: [...parent.grants],
    };
  }
  const parentSet = new Set(parent.grants);
  if (parentSet.has("*")) {
    return {
      tenantId: parent.tenantId,
      principalId: parent.principalId,
      grants: [...requestedGrants],
    };
  }
  const disallowed = requestedGrants.filter((g) => !parentSet.has(g));
  if (disallowed.length > 0) {
    throw new PolicyViolationError(
      `Child run cannot escalate beyond parent grants [${disallowed.join(", ")}]`,
      { disallowedGrants: disallowed, parentPrincipal: parent.principalId },
    );
  }
  return {
    tenantId: parent.tenantId,
    principalId: parent.principalId,
    grants: [...requestedGrants],
  };
}

function minLimit(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

export function computeChildLimits(
  parentLimits: RunLimits | undefined,
  parentCounters: RunCounters,
  requested?: RunLimits,
): RunLimits | undefined {
  if (!parentLimits && !requested) return undefined;
  const remTurns =
    parentLimits?.maxTurns !== undefined ? Math.max(0, parentLimits.maxTurns - parentCounters.turns) : undefined;
  const remTools =
    parentLimits?.maxToolCalls !== undefined
      ? Math.max(0, parentLimits.maxToolCalls - parentCounters.toolCalls)
      : undefined;
  const remInput =
    parentLimits?.maxInputTokens !== undefined
      ? Math.max(0, parentLimits.maxInputTokens - parentCounters.inputTokens)
      : undefined;
  const remOutput =
    parentLimits?.maxOutputTokens !== undefined
      ? Math.max(0, parentLimits.maxOutputTokens - parentCounters.outputTokens)
      : undefined;
  const remTotal =
    parentLimits?.maxTotalTokens !== undefined
      ? Math.max(0, parentLimits.maxTotalTokens - parentCounters.totalTokens)
      : undefined;
  const remCost =
    parentLimits?.maxCostUsd !== undefined
      ? Math.max(0, parentLimits.maxCostUsd - parentCounters.costUsd)
      : undefined;

  return {
    maxTurns: minLimit(remTurns, requested?.maxTurns),
    maxToolCalls: minLimit(remTools, requested?.maxToolCalls),
    maxConcurrentTools: minLimit(parentLimits?.maxConcurrentTools, requested?.maxConcurrentTools),
    maxInputTokens: minLimit(remInput, requested?.maxInputTokens),
    maxOutputTokens: minLimit(remOutput, requested?.maxOutputTokens),
    maxTotalTokens: minLimit(remTotal, requested?.maxTotalTokens),
    maxCostUsd: minLimit(remCost, requested?.maxCostUsd),
    contextMaxTokens: minLimit(parentLimits?.contextMaxTokens, requested?.contextMaxTokens),
  };
}
