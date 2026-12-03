import type {
  JsonSchema,
  Message,
  RunLimits,
  ToolDefinition,
  ToolSchemaEntry,
} from "../contracts/index.js";

export interface AssembledContext {
  systemInstructions: string;
  tools: ToolSchemaEntry[];
  messages: Message[];
  estimatedInputTokens: number;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: Message): number {
  let tokens = 6 + estimateTextTokens(message.role);
  if (message.role === "user") {
    tokens += estimateTextTokens(message.content);
  } else if (message.role === "assistant") {
    tokens += estimateTextTokens(message.content);
    if (message.toolCalls) {
      for (const tc of message.toolCalls) {
        tokens += 8 + estimateTextTokens(tc.name) + estimateTextTokens(JSON.stringify(tc.arguments));
      }
    }
  } else if (message.role === "tool") {
    tokens += 6 + estimateTextTokens(message.toolName) + estimateTextTokens(JSON.stringify(message.content));
  }
  return tokens;
}

function canonicalizeSchema(schema: JsonSchema): JsonSchema {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(schema).sort()) {
    const val = (schema as Record<string, unknown>)[key];
    if (val === undefined) continue;
    if (key === "properties" && typeof val === "object" && val !== null) {
      const sortedProps: Record<string, JsonSchema> = {};
      for (const propKey of Object.keys(val as Record<string, JsonSchema>).sort()) {
        const propVal = (val as Record<string, JsonSchema>)[propKey];
        if (propVal !== undefined) {
          sortedProps[propKey] = canonicalizeSchema(propVal);
        }
      }
      ordered[key] = sortedProps;
    } else if (key === "items" && typeof val === "object" && val !== null) {
      ordered[key] = canonicalizeSchema(val as JsonSchema);
    } else if (key === "required" && Array.isArray(val)) {
      ordered[key] = [...val].sort();
    } else {
      ordered[key] = val;
    }
  }
  return ordered as JsonSchema;
}

export function normalizeSortedToolSchemas(tools: readonly ToolDefinition[]): ToolSchemaEntry[] {
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: canonicalizeSchema(tool.inputSchema),
    }));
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

export function assembleContext(params: {
  instructions: string;
  messages: readonly Message[];
  authorizedTools: readonly ToolDefinition[];
  limits?: RunLimits;
}): AssembledContext {
  const tools = normalizeSortedToolSchemas(params.authorizedTools);
  const prefixTokens =
    estimateTextTokens(params.instructions) +
    tools.reduce(
      (sum, t) =>
        sum + 8 + estimateTextTokens(t.name) + estimateTextTokens(t.description) + estimateTextTokens(JSON.stringify(t.inputSchema)),
      0,
    );

  const groups = groupAtomicTurns(params.messages);
  const maxContextTokens = params.limits?.contextMaxTokens;

  if (maxContextTokens === undefined) {
    const messages = groups.flat();
    const msgTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    return {
      systemInstructions: params.instructions,
      tools,
      messages,
      estimatedInputTokens: prefixTokens + msgTokens,
    };
  }

  const remainingBudget = Math.max(0, maxContextTokens - prefixTokens);
  const selectedGroups: Message[][] = [];
  let usedTokens = 0;

  // Keep most recent groups first; always retain at least the latest group so the current turn is never dropped
  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const grp = groups[idx]!;
    const grpTokens = grp.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    if (selectedGroups.length === 0 || usedTokens + grpTokens <= remainingBudget) {
      selectedGroups.push(grp);
      usedTokens += grpTokens;
    } else {
      break;
    }
  }

  selectedGroups.reverse();
  const messages = selectedGroups.flat();
  return {
    systemInstructions: params.instructions,
    tools,
    messages,
    estimatedInputTokens: prefixTokens + usedTokens,
  };
}
