import type {
  AgentDefinition,
  ContextPolicy,
  Message,
  ModelCapabilities,
  RunLimits,
} from "../contracts/index.js";

export interface ResolvedContextPolicy {
  /** The model's real window, before any cost ceiling. */
  contextWindow?: number;
  /** The window used for budgeting after costWindowRatio is applied. */
  effectiveContextWindow?: number;
  costWindowRatio: number;
  overrideTokens?: number;
  reserveOutputTokens: number;
  usableTokens?: number;
  maintenanceAtTokens?: number;
  backgroundAtTokens?: number;
  compactAtTokens?: number;
  hardCapTokens?: number;
  postCompactTargetTokens?: number;
  maxToolResultTokens: number;
  keepRecentTurns: number;
  keepRecentTokens: number;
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
  const rawWindow = overrideTokens ?? modelWindow ?? DEFAULT_CONTEXT_WINDOW;
  const costWindowRatio = clampRatio(
    context.costWindowRatio,
    1,
    "costWindowRatio",
  );
  const effectiveContextWindow = Math.max(
    1,
    Math.floor(rawWindow * costWindowRatio),
  );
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
  const defaultTarget = 0.55;
  const defaultMaintenance = legacyWindow !== undefined ? 1 : 0.5;

  const maintenanceRatio = clampRatio(
    context.maintenanceAtRatio,
    defaultMaintenance,
    "maintenanceAtRatio",
  );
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
  if (
    maintenanceRatio > backgroundRatio ||
    backgroundRatio > compactRatio ||
    compactRatio > hardCapRatio
  ) {
    throw new Error(
      "ContextPolicy ratios must satisfy maintenanceAtRatio <= backgroundAtRatio <= compactAtRatio <= hardCapRatio",
    );
  }

  const maxOutput = agent.model.maxOutputTokens ?? modelCapabilities?.maxOutputTokens ?? 0;
  const reserveOutputTokens =
    typeof context.reserveOutputTokens === "number"
      ? Math.min(context.reserveOutputTokens, Math.max(1, effectiveContextWindow - 1))
      : overrideTokens !== undefined
        ? 0
        : Math.min(
            Math.max(maxOutput, Math.floor(effectiveContextWindow * 0.1), 4096),
            Math.max(4096, Math.floor(effectiveContextWindow * 0.25)),
          );

  const usableTokens = Math.max(1, effectiveContextWindow - reserveOutputTokens);
  const maxToolResultTokens =
    context.maxToolResultTokens ??
    Math.max(256, Math.min(12_000, Math.floor(usableTokens * 0.1)));
  const summaryMaxTokens =
    context.summaryMaxTokens ??
    legacy?.summaryMaxTokens ??
    Math.max(400, Math.min(2_000, Math.floor(usableTokens * 0.02)));
  const toolOutputMaxTokens =
    context.toolOutputMaxTokens ??
    legacy?.toolOutputMaxTokens ??
    Math.max(256, Math.min(4_000, Math.floor(usableTokens * 0.04)));
  const keepRecentTokens =
    context.keepRecentTokens ??
    Math.max(256, Math.min(20_000, Math.floor(usableTokens * 0.15)));

  return {
    contextWindow: rawWindow,
    effectiveContextWindow,
    costWindowRatio,
    ...(overrideTokens !== undefined ? { overrideTokens } : {}),
    reserveOutputTokens,
    usableTokens,
    maintenanceAtTokens: Math.floor(usableTokens * maintenanceRatio),
    backgroundAtTokens: Math.floor(usableTokens * backgroundRatio),
    compactAtTokens: Math.floor(usableTokens * compactRatio),
    hardCapTokens: Math.floor(usableTokens * hardCapRatio),
    postCompactTargetTokens: Math.floor(usableTokens * targetRatio),
    maxToolResultTokens,
    keepRecentTurns: context.keepRecentTurns ?? legacy?.keepRecentTurns ?? 6,
    keepRecentTokens,
    summaryMaxTokens,
    toolOutputMaxTokens,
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
