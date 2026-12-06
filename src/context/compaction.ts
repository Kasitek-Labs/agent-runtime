import type {
  AgentDefinition,
  CompactionConfig,
  CompactionRecord,
  ContextEnrichment,
  ContextPolicy,
  ExecutionAdapter,
  KnowledgePort,
  MemoryPort,
  Message,
  ModelCapabilities,
  RunIdentity,
  RunLimits,
  ToolDefinition,
} from "../contracts/index.js";
import {
  assembleContext,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  groupAtomicTurns,
  insertBeforeMessageId,
  isRealTurnBoundary,
  normalizeSortedToolSchemas,
  type AssembledContext,
} from "./context-engine.js";
import {
  enrichmentToMessage,
  resolveContextEnrichment,
} from "./enrichment.js";
import {
  resolveContextPolicy,
  type ResolvedContextPolicy,
} from "./policy.js";

export interface CompactionStats {
  compacted: boolean;
  droppedTurns: number;
  prunedToolOutputs: number;
  tokensBefore: number;
  tokensAfter: number;
  summary: boolean;
  truncated: boolean;
  trigger: ContextTrigger;
  contextWindow?: number;
  usableTokens?: number;
  usageRatio?: number;
}

export type ContextTrigger = "none" | "background" | "compact" | "hard_cap";

export interface PreparedContext extends AssembledContext {
  compactionStats: CompactionStats;
  policy: ResolvedContextPolicy;
  compaction?: CompactionRecord;
}

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function ensureMessageIds(messages: readonly Message[]): Message[] {
  return messages.map((message, index) => {
    if (message.id) return structuredClone(message);
    const clone = structuredClone(message);
    clone.id = `msg_${hashString(`${index}:${message.role}:${JSON.stringify(message)}`)}`;
    return clone;
  });
}

function messageTokens(message: Message): number {
  return estimateMessageTokens(message);
}

function groupTokens(group: readonly Message[]): number {
  return group.reduce((sum, message) => sum + messageTokens(message), 0);
}

function defaultSummarizeMessages(
  evicted: readonly Message[],
  maxTokens: number,
  previousSummary?: string,
): string {
  const lines: string[] = [];
  if (previousSummary) {
    lines.push(`Earlier summary: ${previousSummary}`);
  }
  for (const msg of evicted) {
    if (msg.role === "user" || msg.role === "system") {
      lines.push(`User: ${msg.content.slice(0, 500)}`);
    } else if (msg.role === "summary") {
      lines.push(`Summary: ${msg.content.slice(0, 500)}`);
    } else if (msg.role === "assistant") {
      const tools = msg.toolCalls?.map((t) => t.name).join(", ");
      const snippet = msg.content ? msg.content.slice(0, 500) : tools ? `called [${tools}]` : "";
      if (snippet) lines.push(`Assistant: ${snippet}`);
    } else if (msg.role === "tool") {
      const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      lines.push(`Tool(${msg.toolName}): ${raw.slice(0, 300)}`);
    }
  }
  const maxChars = Math.max(120, maxTokens * 4);
  const body = `[Compacted earlier context]\n${lines.join("\n")}`;
  return body.length > maxChars ? `${body.slice(0, maxChars - 3)}...` : body;
}

function pruneToolMessage(
  msg: Message,
  maxToolTokens: number,
): { message: Message; pruned: boolean } {
  if (msg.role !== "tool") return { message: msg, pruned: false };
  const currentTokens = messageTokens(msg);
  if (currentTokens <= maxToolTokens) return { message: msg, pruned: false };
  const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
  const keepChars = Math.max(64, maxToolTokens * 3);
  const original =
    msg.content !== null && typeof msg.content === "object" && !Array.isArray(msg.content)
      ? (msg.content as { artifactRef?: unknown })
      : undefined;
  const artifactRef =
    typeof original?.artifactRef === "string" ? original.artifactRef : undefined;
  return {
    message: {
      ...msg,
      content: {
        compacted: true,
        preview: raw.slice(0, keepChars),
        originalLength: raw.length,
        ...(artifactRef ? { artifactRef } : {}),
      },
    },
    pruned: true,
  };
}

function protectedGroupIndexes(groups: readonly Message[][], keepRecentTurns: number): Set<number> {
  const protectedIdx = new Set<number>();
  let turns = 0;
  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const group = groups[idx]!;
    protectedIdx.add(idx);
    if (isRealTurnBoundary(group)) {
      turns += 1;
      if (turns >= keepRecentTurns) break;
    }
  }
  return protectedIdx;
}

async function applyCompaction(params: {
  runId: string;
  turn: number;
  messages: readonly Message[];
  prefixTokens: number;
  policy: ResolvedContextPolicy;
  limitTokens: number;
  previous?: CompactionRecord;
  executionAdapter?: ExecutionAdapter;
}): Promise<{
  messages: Message[];
  droppedTurns: number;
  prunedToolOutputs: number;
  summary: boolean;
  record?: CompactionRecord;
  tokensAfterMessages: number;
  truncated: boolean;
}> {
  const { policy, limitTokens } = params;
  const groups = groupAtomicTurns(params.messages);
  const protectedIdx = protectedGroupIndexes(groups, policy.keepRecentTurns);

  let prunedToolOutputs = 0;
  const workingGroups = groups.map((group, idx) => {
    if (protectedIdx.has(idx)) return group;
    return group.map((message) => {
      const result = pruneToolMessage(message, policy.toolOutputMaxTokens);
      if (result.pruned) prunedToolOutputs += 1;
      return result.message;
    });
  });

  const firstUserIndex = workingGroups.findIndex((group) =>
    group.some((message) => message.role === "user"),
  );
  const pinnedFirstUser =
    firstUserIndex >= 0
      ? workingGroups[firstUserIndex]!.filter((message) => message.role === "user")
      : [];

  const totalWorking = workingGroups.reduce((sum, group) => sum + groupTokens(group), 0);
  const budgetForMessages = Math.max(0, limitTokens - params.prefixTokens);

  const evicted: Message[] = [];
  let head = 0;
  let droppedTurns = 0;
  let remaining = totalWorking;

  while (
    remaining > budgetForMessages &&
    head < workingGroups.length &&
    !protectedIdx.has(head)
  ) {
    const group = workingGroups[head]!;
    evicted.push(...group);
    remaining -= groupTokens(group);
    if (isRealTurnBoundary(group)) droppedTurns += 1;
    head += 1;
  }

  const keptGroups = workingGroups.slice(head);
  const keptMessages = keptGroups.flat();
  let summaryText: string | Promise<string> | undefined;
  let summary: boolean = false;
  let truncated = false;
  let summarizerFailed = false;
  let record: CompactionRecord | undefined;

  if (evicted.length > 0) {
    const summaryBudget = policy.summaryMaxTokens;
    const fromMessageId = evicted[0]?.id ?? "unknown";
    const toMessageId = evicted[evicted.length - 1]?.id ?? "unknown";
    const sourceHash = hashString(JSON.stringify(evicted));
    const summarize = async (): Promise<string> => {
      if (policy.summarizer) {
        try {
          return await policy.summarizer(evicted, {
            runId: params.runId,
            turn: params.turn,
            fromMessageId,
            toMessageId,
          });
        } catch {
          summarizerFailed = true;
        }
      }
      return defaultSummarizeMessages(evicted, summaryBudget, params.previous?.summary);
    };

    summaryText = params.executionAdapter
      ? params.executionAdapter.executeStep(
          {
            opId: `compact:${params.runId}:${params.turn}:${fromMessageId}:${toMessageId}:${sourceHash}`,
            runId: params.runId,
            turn: params.turn,
            kind: "compaction",
          },
          summarize,
        )
      : summarize();
  }

  const finalize = async (): Promise<{
    messages: Message[];
    droppedTurns: number;
    prunedToolOutputs: number;
    summary: boolean;
    record?: CompactionRecord;
    tokensAfterMessages: number;
    truncated: boolean;
  }> => {
    const resolvedSummary = summaryText !== undefined ? await summaryText : undefined;
    if (resolvedSummary !== undefined) {
      summary = true;
      record = {
        summary: resolvedSummary,
        fromMessageId: evicted[0]?.id ?? "unknown",
        toMessageId: evicted[evicted.length - 1]?.id ?? "unknown",
        sourceHash: hashString(JSON.stringify(evicted)),
        tokens: estimateTextTokens(resolvedSummary),
        strategy: policy.summarizer && !summarizerFailed ? "custom" : "deterministic",
        createdAtTurn: params.turn,
      };
    }

    const pinnedIds = new Set(pinnedFirstUser.map((message) => message.id));
    const keptWithoutPinned = keptMessages.filter((message) => !pinnedIds.has(message.id));
    const summaryMessage: Message | undefined =
      resolvedSummary !== undefined
        ? { id: `summary_${hashString(resolvedSummary)}`, role: "summary", content: resolvedSummary }
        : undefined;

    let output = [
      ...(summaryMessage ? [summaryMessage] : []),
      ...pinnedFirstUser,
      ...keptWithoutPinned,
    ];

    // Hard cap: drop oldest unpinned groups, then truncate the largest remaining item.
    let outputTokens = output.reduce((sum, message) => sum + messageTokens(message), 0);
    const latestUserId = [...output].reverse().find((message) => message.role === "user")?.id;
    const protectedIds = new Set<string>(
      [
        summaryMessage?.id,
        ...pinnedFirstUser.map((message) => message.id),
        latestUserId,
      ].filter((id): id is string => id !== undefined),
    );
    while (outputTokens > budgetForMessages && output.length > 1) {
      const dropIdx = output.findIndex((message) => !message.id || !protectedIds.has(message.id));
      if (dropIdx === -1) break;
      const [removed] = output.splice(dropIdx, 1);
      if (removed) outputTokens -= messageTokens(removed);
    }

    for (let attempt = 0; attempt < 12 && outputTokens > budgetForMessages; attempt += 1) {
      const largest = output
        .map((message, index) => ({ message, index, tokens: messageTokens(message) }))
        .sort((a, b) => b.tokens - a.tokens)[0];
      if (!largest || largest.tokens <= 64) break;
      truncated = true;
      const raw =
        largest.message.role === "tool"
          ? typeof largest.message.content === "string"
            ? largest.message.content
            : JSON.stringify(largest.message.content)
          : largest.message.content;
      const keep = Math.max(64, Math.floor(raw.length / 2));
      const preview = raw.slice(0, keep);
      if (largest.message.role === "tool") {
        output[largest.index] = {
          ...largest.message,
          content: { truncated: true, preview, originalLength: raw.length },
        };
      } else {
        output[largest.index] = {
          ...largest.message,
          content: `${preview}[truncated]`,
        };
      }
      outputTokens = output.reduce((sum, message) => sum + messageTokens(message), 0);
    }

    return {
      messages: output,
      droppedTurns,
      prunedToolOutputs,
      summary,
      ...(record ? { record } : {}),
      tokensAfterMessages: outputTokens,
      truncated,
    };
  };

  return await finalize();
}

export async function buildContextWithCompaction(params: {
  runId: string;
  turn?: number;
  identity: RunIdentity;
  instructions: string;
  messages: readonly Message[];
  authorizedTools: readonly ToolDefinition[];
  limits?: RunLimits;
  compaction?: CompactionConfig;
  context?: ContextPolicy;
  agent?: AgentDefinition;
  modelCapabilities?: ModelCapabilities;
  memory?: MemoryPort;
  knowledge?: KnowledgePort;
  enrichment?: ContextEnrichment;
  compactionRecord?: CompactionRecord;
  executionAdapter?: ExecutionAdapter;
  wrapUp?: boolean;
}): Promise<PreparedContext> {
  const turn = params.turn ?? 0;
  const messages = ensureMessageIds(params.messages);
  const policy = params.agent
    ? resolveContextPolicy(params.agent, params.modelCapabilities)
    : resolveContextPolicy(
        {
          id: "context-only",
          instructions: params.instructions,
          model: { model: "unknown" },
          ...(params.context ? { context: params.context } : {}),
          ...(params.compaction ? { compaction: params.compaction } : {}),
          ...(params.limits ? { limits: params.limits } : {}),
        },
        params.modelCapabilities,
      );

  let enrichment = params.enrichment;
  if (!enrichment && (params.memory || params.knowledge)) {
    const latestUser = [...messages].reverse().find((message): message is Extract<Message, { role: "user" }> => message.role === "user");
    if (latestUser) {
      enrichment = await resolveContextEnrichment({
        runId: params.runId,
        ...(params.agent ? { retrieval: params.agent.retrieval } : {}),
        identity: params.identity,
        queryText: latestUser.content,
        forMessageId: latestUser.id ?? "latest",
        ...(params.memory ? { memory: params.memory } : {}),
        ...(params.knowledge ? { knowledge: params.knowledge } : {}),
      });
    }
  }

  const enrichedMessages = enrichment
    ? (() => {
        const message = enrichmentToMessage(enrichment);
        return message
          ? insertBeforeMessageId(messages, enrichment.forMessageId, message)
          : messages;
      })()
    : messages;

  const instructions = params.wrapUp
    ? `${params.instructions}\n\n[Budget notice] Wrap up now with the best answer you have. Do not call more tools.`
    : params.instructions;

  const tools = normalizeSortedToolSchemas(params.authorizedTools);
  let workingMessages = enrichedMessages;
  if (params.compactionRecord) {
    const boundaryIndex = workingMessages.findIndex(
      (message) => message.id === params.compactionRecord!.toMessageId,
    );
    if (boundaryIndex >= 0) {
      workingMessages = [
        {
          id: `summary_${params.compactionRecord.sourceHash}`,
          role: "summary",
          content: params.compactionRecord.summary,
        },
        ...workingMessages.slice(boundaryIndex + 1),
      ];
    }
  }
  const prefixTokens = estimateTextTokens(instructions) + estimateToolSchemaTokens(tools);
  const tokensBefore = workingMessages.reduce((sum, message) => sum + messageTokens(message), 0);
  const totalInput = prefixTokens + tokensBefore;

  const usable = policy.usableTokens;
  if (usable === undefined) {
    return {
      systemInstructions: instructions,
      tools,
      messages: workingMessages,
      estimatedInputTokens: totalInput,
      compactionStats: {
        compacted: false,
        droppedTurns: 0,
        prunedToolOutputs: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
        summary: false,
        truncated: false,
        trigger: "none",
        ...(policy.contextWindow !== undefined ? { contextWindow: policy.contextWindow } : {}),
        ...(usable !== undefined ? { usableTokens: usable, usageRatio: totalInput / usable } : {}),
      },
      policy,
    };
  }

  const trigger: ContextTrigger =
    totalInput >= (policy.hardCapTokens ?? usable)
      ? "hard_cap"
      : totalInput >= (policy.compactAtTokens ?? usable)
        ? "compact"
        : totalInput >= (policy.backgroundAtTokens ?? usable)
          ? "background"
          : "none";

  if (trigger === "none") {
    return {
      systemInstructions: instructions,
      tools,
      messages: workingMessages,
      estimatedInputTokens: totalInput,
      compactionStats: {
        compacted: false,
        droppedTurns: 0,
        prunedToolOutputs: 0,
        tokensBefore,
        tokensAfter: tokensBefore,
        summary: false,
        truncated: false,
        trigger,
        contextWindow: policy.contextWindow,
        usableTokens: usable,
        usageRatio: totalInput / usable,
      },
      policy,
    };
  }

  const limitTokens =
    policy.postCompactTargetTokens ??
    (trigger === "hard_cap"
      ? (policy.hardCapTokens ?? usable)
      : (policy.compactAtTokens ?? usable));

  const compacted = await applyCompaction({
    runId: params.runId,
    turn,
    messages: workingMessages,
    prefixTokens,
    policy,
    limitTokens,
    ...(params.compactionRecord ? { previous: params.compactionRecord } : {}),
    ...(params.executionAdapter ? { executionAdapter: params.executionAdapter } : {}),
  });

  const estimatedInputTokens = prefixTokens + compacted.tokensAfterMessages;
  return {
    systemInstructions: instructions,
    tools,
    messages: compacted.messages,
    estimatedInputTokens,
    compactionStats: {
      compacted:
        compacted.droppedTurns > 0 ||
        compacted.prunedToolOutputs > 0 ||
        compacted.summary,
      droppedTurns: compacted.droppedTurns,
      prunedToolOutputs: compacted.prunedToolOutputs,
      tokensBefore,
      tokensAfter: compacted.tokensAfterMessages,
      summary: compacted.summary,
      truncated: compacted.truncated,
      trigger,
      contextWindow: policy.contextWindow,
      usableTokens: usable,
      usageRatio: estimatedInputTokens / usable,
    },
    policy,
    ...(compacted.record ? { compaction: compacted.record } : {}),
  };
}
