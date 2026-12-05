import {
  BudgetExceededError,
  PolicyViolationError,
  RunCancelledError,
  type CommercialBudget,
  type JsonObject,
  type LimitReason,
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

  const remDuration =
    parentLimits?.maxDurationMs !== undefined
      ? Math.max(0, parentLimits.maxDurationMs)
      : undefined;

  return {
    maxTurns: minLimit(remTurns, requested?.maxTurns),
    maxToolCalls: minLimit(remTools, requested?.maxToolCalls),
    maxConcurrentTools: minLimit(parentLimits?.maxConcurrentTools, requested?.maxConcurrentTools),
    maxDurationMs: minLimit(remDuration, requested?.maxDurationMs),
    wrapUpAtRemainingTurns: minLimit(
      parentLimits?.wrapUpAtRemainingTurns,
      requested?.wrapUpAtRemainingTurns,
    ),
    maxInputTokens: minLimit(remInput, requested?.maxInputTokens),
    maxOutputTokens: minLimit(remOutput, requested?.maxOutputTokens),
    maxTotalTokens: minLimit(remTotal, requested?.maxTotalTokens),
    maxCostUsd: minLimit(remCost, requested?.maxCostUsd),
    contextMaxTokens: minLimit(parentLimits?.contextMaxTokens, requested?.contextMaxTokens),
  };
}

export const DEFAULT_MAX_TURNS = 50;
export const DEFAULT_MAX_TOOL_CALLS = 200;
export const DEFAULT_MAX_CALLS_PER_TOOL = 3;
export const DEFAULT_MAX_DURATION_MS = 30 * 60 * 1000;
export const DEFAULT_WRAP_UP_AT_REMAINING_TURNS = 1;

export interface ResolvedSafetyLimits {
  maxTurns: number;
  maxToolCalls: number;
  maxCallsPerTool: number;
  maxConcurrentTools: number;
  maxDurationMs: number;
  wrapUpAtRemainingTurns: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  contextMaxTokens?: number;
}

export function resolveSafetyLimits(
  limits: RunLimits | undefined,
  budget?: CommercialBudget,
): ResolvedSafetyLimits {
  const maxInputTokens = budget?.maxInputTokens ?? limits?.maxInputTokens;
  const maxOutputTokens = budget?.maxOutputTokens ?? limits?.maxOutputTokens;
  const maxTotalTokens = budget?.maxTotalTokens ?? limits?.maxTotalTokens;
  const maxCostUsd = budget?.maxCostUsd ?? limits?.maxCostUsd;
  return {
    maxTurns: limits?.maxTurns ?? DEFAULT_MAX_TURNS,
    maxToolCalls: limits?.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
    maxCallsPerTool: limits?.maxCallsPerTool ?? DEFAULT_MAX_CALLS_PER_TOOL,
    maxConcurrentTools: limits?.maxConcurrentTools ?? 1,
    maxDurationMs: limits?.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
    wrapUpAtRemainingTurns: limits?.wrapUpAtRemainingTurns ?? DEFAULT_WRAP_UP_AT_REMAINING_TURNS,
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(limits?.contextMaxTokens !== undefined ? { contextMaxTokens: limits.contextMaxTokens } : {}),
  };
}

export interface BudgetSnapshot {
  approaching: LimitReason[];
  exhausted: LimitReason[];
  remainingTurns: number;
  remainingToolCalls: number;
  remainingDurationMs: number;
  remainingInputTokens?: number;
  remainingOutputTokens?: number;
  remainingTotalTokens?: number;
  remainingCostUsd?: number;
}


export function evaluateBudget(params: {
  counters: RunCounters;
  limits: ResolvedSafetyLimits;
  nextTurn: number;
  elapsedMs: number;
  estimatedNextInputTokens?: number;
  pricingKnown?: boolean;
}): BudgetSnapshot {
  const { counters, limits, nextTurn, elapsedMs } = params;
  const approaching: LimitReason[] = [];
  const exhausted: LimitReason[] = [];

  const remainingTurns = limits.maxTurns - nextTurn + 1;
  if (remainingTurns <= 0) exhausted.push("turns");
  else if (remainingTurns <= limits.wrapUpAtRemainingTurns) approaching.push("turns");

  const remainingToolCalls = limits.maxToolCalls - counters.toolCalls;
  if (remainingToolCalls <= 0) exhausted.push("tool_calls");

  const remainingDurationMs = limits.maxDurationMs - elapsedMs;
  if (remainingDurationMs <= 0) exhausted.push("duration");
  else if (remainingDurationMs <= Math.min(60_000, limits.maxDurationMs * 0.1)) {
    approaching.push("duration");
  }

  const remainingInputTokens =
    limits.maxInputTokens !== undefined
      ? limits.maxInputTokens - counters.inputTokens
      : undefined;
  if (remainingInputTokens !== undefined) {
    if (remainingInputTokens <= 0) exhausted.push("input_tokens");
    else if (
      params.estimatedNextInputTokens !== undefined &&
      params.estimatedNextInputTokens >= remainingInputTokens
    ) {
      approaching.push("input_tokens");
    }
  }

  const remainingOutputTokens =
    limits.maxOutputTokens !== undefined
      ? limits.maxOutputTokens - counters.outputTokens
      : undefined;
  if (remainingOutputTokens !== undefined) {
    if (remainingOutputTokens <= 0) exhausted.push("output_tokens");
    else if (remainingOutputTokens <= 1024) approaching.push("output_tokens");
  }

  const remainingTotalTokens =
    limits.maxTotalTokens !== undefined
      ? limits.maxTotalTokens - counters.totalTokens
      : undefined;
  if (remainingTotalTokens !== undefined) {
    if (remainingTotalTokens <= 0) exhausted.push("total_tokens");
    else if (
      limits.maxTotalTokens !== undefined &&
      remainingTotalTokens <= Math.min(4096, limits.maxTotalTokens * 0.1)
    ) {
      approaching.push("total_tokens");
    }
  }

  const costKnown = params.pricingKnown !== false;
  const remainingCostUsd =
    limits.maxCostUsd !== undefined && costKnown
      ? limits.maxCostUsd - counters.costUsd
      : undefined;
  if (remainingCostUsd !== undefined) {
    if (remainingCostUsd <= 0) exhausted.push("cost");
    else if (limits.maxCostUsd !== undefined && remainingCostUsd <= limits.maxCostUsd * 0.1) {
      approaching.push("cost");
    }
  }

  return {
    approaching,
    exhausted,
    remainingTurns,
    remainingToolCalls,
    remainingDurationMs,
    ...(remainingInputTokens !== undefined ? { remainingInputTokens } : {}),
    ...(remainingOutputTokens !== undefined ? { remainingOutputTokens } : {}),
    ...(remainingTotalTokens !== undefined ? { remainingTotalTokens } : {}),
    ...(remainingCostUsd !== undefined ? { remainingCostUsd } : {}),
  };
}

export function computeCostUsd(
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
  },
  pricing: {
    inputPerMillionUsd?: number;
    outputPerMillionUsd?: number;
    cachedInputPerMillionUsd?: number;
  } | undefined,
): number | undefined {
  if (!pricing) return undefined;
  const cached = usage.cachedInputTokens ?? 0;
  const uncachedInput = Math.max(0, usage.inputTokens - cached);
  const inputRate = pricing.inputPerMillionUsd;
  const outputRate = pricing.outputPerMillionUsd;
  const cachedRate = pricing.cachedInputPerMillionUsd ?? inputRate;
  if (inputRate === undefined || outputRate === undefined) return undefined;
  return (
    (uncachedInput / 1_000_000) * inputRate +
    (cached / 1_000_000) * (cachedRate ?? inputRate) +
    (usage.outputTokens / 1_000_000) * outputRate
  );
}
