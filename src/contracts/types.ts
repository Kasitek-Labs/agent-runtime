export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: readonly JsonPrimitive[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export interface RunIdentity {
  tenantId?: string;
  principalId: string;
  grants: readonly string[];
}

export interface RunLimits {
  maxTurns?: number;
  maxToolCalls?: number;
  maxConcurrentTools?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  contextMaxTokens?: number;
}

export interface CompactionConfig {
  enabled?: boolean;
  toolOutputMaxTokens?: number;
  keepRecentTurns?: number;
  summaryMaxTokens?: number;
  summarizer?: (messages: readonly Message[]) => Promise<string> | string;
}

export interface MemoryEntry {
  id: string;
  runId?: string;
  tenantId?: string;
  principalId?: string;
  key?: string;
  content: string;
  metadata?: JsonObject;
  createdAtMs: number;
}

export interface MemoryQuery {
  runId: string;
  identity: RunIdentity;
  queryText: string;
  limit?: number;
}

export interface KnowledgeSnippet {
  id: string;
  source: string;
  content: string;
  score?: number;
  metadata?: JsonObject;
}

export interface KnowledgeQuery {
  runId: string;
  identity: RunIdentity;
  queryText: string;
  limit?: number;
}

export interface RedactionConfig {
  secrets?: readonly string[];
  patterns?: readonly RegExp[];
  replacement?: string;
}

export interface ModelConfig {
  provider?: string;
  model: string;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ToolCallRequest {
  callId: string;
  name: string;
  arguments: JsonObject;
}

export type Message =
  | {
      role: "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string;
      toolCalls?: readonly ToolCallRequest[];
    }
  | {
      role: "tool";
      callId: string;
      toolName: string;
      content: JsonValue;
      isError?: boolean;
    };

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

export interface RunCounters {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  costUsd: number;
}

export interface RunInput {
  runId?: string;
  prompt?: string;
  messages?: readonly Message[];
  metadata?: JsonObject;
}
