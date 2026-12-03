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
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  contextMaxTokens?: number;
}

export interface ModelConfig {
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

export interface ToolExecutionContext {
  runId: string;
  turn: number;
  callId: string;
  identity: RunIdentity;
  signal: AbortSignal;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  requiredGrants?: readonly string[];
  requiresApproval?: boolean | ((args: JsonObject, identity: RunIdentity) => boolean);
  execute(args: JsonObject, ctx: ToolExecutionContext): Promise<JsonValue>;
}

export type UnauthorizedToolMode = "deny-to-model" | "fail-run";

export interface AgentDefinition {
  id: string;
  name?: string;
  version?: string;
  instructions: string;
  model: ModelConfig;
  tools?: readonly ToolDefinition[];
  limits?: RunLimits;
  unauthorizedToolMode?: UnauthorizedToolMode;
}
