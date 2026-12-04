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
  if (message.role === "user" || message.role === "system" || message.role === "summary") {
    tokens += estimateTextTokens(message.content);
    for (const part of message.parts ?? []) {
      if (part.type === "text" || part.type === "reasoning") {
        tokens += estimateTextTokens(part.text);
      } else {
        tokens += 256;
      }
    }
    return tokens;
  }
  if (message.role === "assistant") {
    tokens += estimateTextTokens(message.content);
    for (const part of message.parts ?? []) {
      if (part.type === "text" || part.type === "reasoning") {
        tokens += estimateTextTokens(part.text);
      } else {
        tokens += 256;
      }
    }
    if (message.toolCalls) {
      for (const tc of message.toolCalls) {
        tokens += 8 + estimateTextTokens(tc.name) + estimateTextTokens(JSON.stringify(tc.arguments));
      }
    }
    return tokens;
  }
  if (message.role === "tool") {
    tokens += 6 + estimateTextTokens(message.toolName) + estimateTextTokens(JSON.stringify(message.content));
    return tokens;
  }
  return tokens;
}

export function estimateToolSchemaTokens(tools: readonly ToolSchemaEntry[]): number {
  return tools.reduce(
    (sum, t) =>
      sum +
      8 +
      estimateTextTokens(t.name) +
      estimateTextTokens(t.description) +
      estimateTextTokens(JSON.stringify(t.inputSchema)),
    0,
  );
}

function canonicalizeSchema(schema: JsonSchema): JsonSchema {
  const ordered: Record<string, unknown> = {};
  const schemaRecord = schema as Record<string, unknown>;
  for (const key of Object.keys(schemaRecord).sort()) {
    const val = schemaRecord[key];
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
    } else if (key === "$defs" && typeof val === "object" && val !== null) {
      const sortedDefs: Record<string, JsonSchema> = {};
      for (const defKey of Object.keys(val as Record<string, JsonSchema>).sort()) {
        const defVal = (val as Record<string, JsonSchema>)[defKey];
        if (defVal !== undefined) sortedDefs[defKey] = canonicalizeSchema(defVal);
      }
      ordered[key] = sortedDefs;
    } else if (key === "items" && typeof val === "object" && val !== null) {
      ordered[key] = canonicalizeSchema(val as JsonSchema);
    } else if (key === "oneOf" || key === "anyOf" || key === "allOf") {
      if (Array.isArray(val)) {
        ordered[key] = val.map((item) => canonicalizeSchema(item as JsonSchema));
      }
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

export function groupAtomicTurns(messages: readonly Message[]): Message[][] {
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

export function isRealTurnBoundary(group: readonly Message[]): boolean {
  return group.some((m) => m.role === "user");
}

export function assembleContext(params: {
  instructions: string;
  messages: readonly Message[];
  authorizedTools: readonly ToolDefinition[];
  limits?: RunLimits;
}): AssembledContext {
  const tools = normalizeSortedToolSchemas(params.authorizedTools);
  const prefixTokens = estimateTextTokens(params.instructions) + estimateToolSchemaTokens(tools);

  const groups = groupAtomicTurns(params.messages);
  // Deprecated: this helper no longer drops history. Runtime assembly goes
  // through buildContextWithCompaction, which emits events for every drop.
  const messages = groups.flat();
  const msgTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  return {
    systemInstructions: params.instructions,
    tools,
    messages,
    estimatedInputTokens: prefixTokens + msgTokens,
  };
}

export function insertBeforeMessageId(
  messages: readonly Message[],
  messageId: string | undefined,
  insertion: Message,
): Message[] {
  const out = structuredClone([...messages]);
  if (!messageId) {
    out.push(insertion);
    return out;
  }
  const index = out.findIndex((m) => m.id === messageId);
  if (index === -1) {
    out.push(insertion);
    return out;
  }
  out.splice(index, 0, insertion);
  return out;
}
