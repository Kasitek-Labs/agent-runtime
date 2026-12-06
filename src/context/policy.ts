import type {
  AgentDefinition,
  ContextPolicy,
  Message,
  ModelCapabilities,
  RunLimits,
} from "../contracts/index.js";

export interface ResolvedContextPolicy {
  contextWindow?: number;
  overrideTokens?: number;
  reserveOutputTokens: number;
  usableTokens?: number;
  backgroundAtTokens?: number;
  compactAtTokens?: number;
  hardCapTokens?: number;
  postCompactTargetTokens?: number;
  maxToolResultTokens: number;
  keepRecentTurns: number;
  summaryMaxTokens: number;
  toolOutputMaxTokens: number;
  summarizer?: ContextPolicy["summarizer"];
  source: "model" | "context" | "legacy" | "default" | "none";
}

/** Conservative window when the provider or model does not publish one. */
const DEFAULT_CONTEXT_WINDOW = 32_000;

function clampRatio(value: number | undefined, fallback: number, name: string): number {
  const v = value ?? fallback;
  if (!Number.isFinite(v) || v <= 0 || v > 1) {
    throw new Error(`${name} must be between 0 and 1 (got ${String(value)})`);
  }
  return v;
}

export function resolveContextPolicy(
  agent: AgentDefinition,
  modelCapabilities?: ModelCapabilities,
): ResolvedContextPolicy {
  const context: ContextPolicy = agent.context ?? {};
  const legacy = agent.compaction;
  const limits: RunLimits | undefined = agent.limits;

  const modelWindow =
    context.contextWindow ??
    agent.model.contextWindow ??
    agent.model.capabilities?.contextWindow ??
    modelCapabilities?.contextWindow;

  const legacyWindow =
    limits?.contextMaxTokens !== undefined && modelWindow === undefined
      ? limits.contextMaxTokens
      : undefined;

  const overrideTokens = context.overrideTokens ?? legacyWindow;
  const rawWindow = overrideTokens ?? modelWindow;
  const contextWindow =
    rawWindow !== undefined
      ? context.costWindowCap !== undefined
        ? Math.min(rawWindow, context.costWindowCap)
        : rawWindow
      : DEFAULT_CONTEXT_WINDOW;
  const source: ResolvedContextPolicy["source"] =
    overrideTokens !== undefined
      ? legacyWindow !== undefined
        ? "legacy"
        : "context"
      : modelWindow !== undefined
        ? "model"
        : "default";

  const defaultBackground = legacyWindow !== undefined ? 1 : 0.65;
  const defaultCompact = legacyWindow !== undefined ? 1 : 0.8;
  const defaultHardCap = legacyWindow !== undefined ? 1 : 0.95;
  const defaultTarget = legacyWindow !== undefined ? 0.55 : 0.55;

  const backgroundRatio = clampRatio(
    context.backgroundAtRatio,
    defaultBackground,
    "backgroundAtRatio",
  );
  const compactRatio = clampRatio(context.compactAtRatio, defaultCompact, "compactAtRatio");
  const hardCapRatio = clampRatio(context.hardCapRatio, defaultHardCap, "hardCapRatio");
  const targetRatio = clampRatio(
    context.postCompactTargetRatio,
    defaultTarget,
    "postCompactTargetRatio",
  );
  if (backgroundRatio > compactRatio || compactRatio > hardCapRatio) {
    throw new Error(
      "ContextPolicy ratios must satisfy backgroundAtRatio <= compactAtRatio <= hardCapRatio",
    );
  }

  const maxOutput = agent.model.maxOutputTokens ?? modelCapabilities?.maxOutputTokens ?? 0;
  const reserveOutputTokens =
    typeof context.reserveOutputTokens === "number"
      ? context.reserveOutputTokens
      : overrideTokens !== undefined
        ? 0
        : contextWindow !== undefined
          ? Math.min(
              Math.max(maxOutput, Math.floor(contextWindow * 0.1), 4096),
              Math.max(1, contextWindow - 1),
            )
          : 0;

  const usableTokens =
    contextWindow !== undefined
      ? Math.max(1, contextWindow - reserveOutputTokens)
      : undefined;

  const maxToolResultTokens =
    context.maxToolResultTokens ??
    (usableTokens !== undefined
      ? Math.min(4_000, Math.floor(usableTokens * 0.1))
      : 4_000);

  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(overrideTokens !== undefined ? { overrideTokens } : {}),
    reserveOutputTokens,
    ...(usableTokens !== undefined ? { usableTokens } : {}),
    ...(usableTokens !== undefined
      ? {
          backgroundAtTokens: Math.floor(usableTokens * backgroundRatio),
          compactAtTokens: Math.floor(usableTokens * compactRatio),
          hardCapTokens: Math.floor(usableTokens * hardCapRatio),
          postCompactTargetTokens: Math.floor(usableTokens * targetRatio),
        }
      : {}),
    maxToolResultTokens,
    keepRecentTurns: context.keepRecentTurns ?? legacy?.keepRecentTurns ?? 6,
    summaryMaxTokens: context.summaryMaxTokens ?? legacy?.summaryMaxTokens ?? 400,
    toolOutputMaxTokens:
      context.toolOutputMaxTokens ??
      legacy?.toolOutputMaxTokens ??
      Math.max(64, maxToolResultTokens),
    ...(context.summarizer ?? legacy?.summarizer
      ? { summarizer: context.summarizer ?? legacy?.summarizer }
      : {}),
    source,
  };
}

export function hasUsableContextBudget(policy: ResolvedContextPolicy): boolean {
  return policy.usableTokens !== undefined;
}

export function formatTokenEstimate(value: number | undefined): string {
  return value === undefined ? "unbounded" : String(value);
}

export function isCompactionCandidate(message: Message, threshold: number): boolean {
  if (message.role !== "tool") return false;
  return JSON.stringify(message.content).length / 4 > threshold;
}
