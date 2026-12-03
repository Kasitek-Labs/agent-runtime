import type {
  CompactionConfig,
  KnowledgePort,
  MemoryPort,
  Message,
  RunIdentity,
  RunLimits,
  ToolDefinition,
} from "../contracts/index.js";
import {
  assembleContext,
  estimateMessageTokens,
  estimateTextTokens,
  normalizeSortedToolSchemas,
  type AssembledContext,
} from "./context-engine.js";

export interface CompactionStats {
  compacted: boolean;
  droppedTurns: number;
  prunedToolOutputs: number;
  tokensBefore: number;
  tokensAfter: number;
}

export interface PreparedContext extends AssembledContext {
  compactionStats: CompactionStats;
}

function groupAtomicTurns(messages: readonly Message[]): Message[][] {
  const groups: Message[][] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const group: Message[] = [structuredClone(msg)];
      const expectedIds = new Set(msg.toolCalls.map((tc) => tc.callId));
      let j = i + 1;
      while (j < messages.length) {
        const next = messages[j]!;
        if (next.role === "tool" && expectedIds.has(next.callId)) {
          group.push(structuredClone(next));
          j += 1;
        } else {
          break;
        }
      }
      groups.push(group);
      i = j;
    } else {
      groups.push([structuredClone(msg)]);
      i += 1;
    }
  }
  return groups;
}

function defaultSummarizeMessages(evicted: readonly Message[], maxTokens: number): string {
  const lines: string[] = [];
  for (const msg of evicted) {
    if (msg.role === "user") {
      lines.push(`User: ${msg.content.slice(0, 120)}`);
    } else if (msg.role === "assistant") {
      const tools = msg.toolCalls?.map((t) => t.name).join(", ");
      const snippet = msg.content ? msg.content.slice(0, 120) : tools ? `called [${tools}]` : "";
      if (snippet) lines.push(`Assistant: ${snippet}`);
    } else {
      const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      lines.push(`Tool(${msg.toolName}): ${raw.slice(0, 100)}`);
    }
  }
  const maxChars = Math.max(80, maxTokens * 4);
  const body = `[Compacted earlier context]\n${lines.join("\n")}`;
  return body.length > maxChars ? `${body.slice(0, maxChars - 3)}...` : body;
}

function pruneToolMessage(msg: Message, maxToolTokens: number): { message: Message; pruned: boolean } {
  if (msg.role !== "tool") return { message: msg, pruned: false };
  const currentTokens = estimateMessageTokens(msg);
  if (currentTokens <= maxToolTokens) return { message: msg, pruned: false };
  const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
  const keepChars = Math.max(32, maxToolTokens * 3);
  return {
    message: {
      ...msg,
      content: {
        compacted: true,
        preview: raw.slice(0, keepChars),
        originalLength: raw.length,
      },
    },
    pruned: true,
  };
}

export async function buildContextWithCompaction(params: {
  runId: string;
  identity: RunIdentity;
  instructions: string;
  messages: readonly Message[];
  authorizedTools: readonly ToolDefinition[];
  limits?: RunLimits;
  compaction?: CompactionConfig;
  memory?: MemoryPort;
  knowledge?: KnowledgePort;
}): Promise<PreparedContext> {
  const baseMessages: Message[] = structuredClone([...params.messages]);

  // Retrieve optional memory & knowledge snippets keyed by latest user prompt without mutating system prefix
  const lastUser = [...baseMessages].reverse().find((m) => m.role === "user");
  const queryText = lastUser?.role === "user" ? lastUser.content : "";

  if (queryText && (params.memory || params.knowledge)) {
    const sections: string[] = [];
    if (params.memory) {
      const memories = await params.memory.read({
        runId: params.runId,
        identity: params.identity,
        queryText,
        limit: 5,
      });
      if (memories.length > 0) {
        sections.push(
          "Relevant memory:\n" + memories.map((m) => `- ${m.key ? `${m.key}: ` : ""}${m.content}`).join("\n"),
        );
      }
    }
    if (params.knowledge) {
      const snippets = await params.knowledge.retrieve({
        runId: params.runId,
        identity: params.identity,
        queryText,
        limit: 5,
      });
      if (snippets.length > 0) {
        sections.push(
          "Retrieved knowledge:\n" + snippets.map((s) => `- [${s.source}] ${s.content}`).join("\n"),
        );
      }
    }
    if (sections.length > 0) {
      baseMessages.unshift({
        role: "user",
        content: `[Context Enrichment]\n${sections.join("\n\n")}`,
      });
    }
  }

  const maxContextTokens = params.limits?.contextMaxTokens;
  const compactionEnabled = Boolean(params.compaction && params.compaction.enabled !== false);

  if (!compactionEnabled || maxContextTokens === undefined) {
    const assembled = assembleContext({
      instructions: params.instructions,
      messages: baseMessages,
      authorizedTools: params.authorizedTools,
      limits: params.limits,
    });
    const rawTokens = baseMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
    return {
      ...assembled,
      compactionStats: {
        compacted: false,
        droppedTurns: 0,
        prunedToolOutputs: 0,
        tokensBefore: rawTokens,
        tokensAfter: rawTokens,
      },
    };
  }

  const tools = normalizeSortedToolSchemas(params.authorizedTools);
  const prefixTokens =
    estimateTextTokens(params.instructions) +
    tools.reduce(
      (sum, t) =>
        sum + 8 + estimateTextTokens(t.name) + estimateTextTokens(t.description) + estimateTextTokens(JSON.stringify(t.inputSchema)),
      0,
    );
  const remainingBudget = Math.max(0, maxContextTokens - prefixTokens);

  const groups = groupAtomicTurns(baseMessages);
  const tokensBefore = groups.flat().reduce((s, m) => s + estimateMessageTokens(m), 0);
  const keepRecentTurns = Math.max(1, params.compaction?.keepRecentTurns ?? 1);
  const toolMaxTokens = params.compaction?.toolOutputMaxTokens ?? Math.max(64, Math.floor(remainingBudget / 4));

  let prunedToolOutputs = 0;
  const workingGroups = groups.map((grp, idx) => {
    const isProtectedRecent = idx >= groups.length - keepRecentTurns;
    if (isProtectedRecent) return grp;
    return grp.map((msg) => {
      const res = pruneToolMessage(msg, toolMaxTokens);
      if (res.pruned) prunedToolOutputs += 1;
      return res.message;
    });
  });

  const groupTokens = (grp: Message[]) => grp.reduce((s, m) => s + estimateMessageTokens(m), 0);
  let totalMsgTokens = workingGroups.reduce((s, g) => s + groupTokens(g), 0);

  const evictedMessages: Message[] = [];
  let droppedTurns = 0;
  let headIdx = 0;

  // Compact oldest groups beyond keepRecentTurns until within budget
  const summaryBudget = params.compaction?.summaryMaxTokens ?? 180;
  while (totalMsgTokens > remainingBudget && workingGroups.length - headIdx > keepRecentTurns) {
    const evicted = workingGroups[headIdx]!;
    evictedMessages.push(...evicted);
    totalMsgTokens -= groupTokens(evicted);
    droppedTurns += 1;
    headIdx += 1;
  }

  const keptMessages = workingGroups.slice(headIdx).flat();
  let finalMessages = keptMessages;

  if (evictedMessages.length > 0) {
    const summaryText = params.compaction?.summarizer
      ? await params.compaction.summarizer(evictedMessages)
      : defaultSummarizeMessages(evictedMessages, summaryBudget);
    const summaryMsg: Message = { role: "user", content: summaryText };
    finalMessages = [summaryMsg, ...keptMessages];
  }

  const tokensAfter = finalMessages.reduce((s, m) => s + estimateMessageTokens(m), 0);
  return {
    systemInstructions: params.instructions,
    tools,
    messages: finalMessages,
    estimatedInputTokens: prefixTokens + tokensAfter,
    compactionStats: {
      compacted: droppedTurns > 0 || prunedToolOutputs > 0,
      droppedTurns,
      prunedToolOutputs,
      tokensBefore,
      tokensAfter,
    },
  };
}
