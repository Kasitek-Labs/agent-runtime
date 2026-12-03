import type { RunState } from "./lifecycle.js";
import type {
  JsonObject,
  JsonSchema,
  Message,
  RunIdentity,
  ToolCallRequest,
  UsageMetrics,
} from "./types.js";

export interface ToolSchemaEntry {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ModelRequest {
  model: string;
  systemInstructions: string;
  messages: readonly Message[];
  tools: readonly ToolSchemaEntry[];
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ModelDelta {
  type: "text.delta";
  delta: string;
}

export interface ModelResponse {
  content: string;
  toolCalls: readonly ToolCallRequest[];
  finishReason: "stop" | "tool_calls" | "length" | "error";
  usage: UsageMetrics;
}

export interface ModelGenerateOptions {
  signal?: AbortSignal;
  onDelta?: (delta: ModelDelta) => void;
}

export interface ModelProviderPort {
  readonly id: string;
  generate(request: ModelRequest, options?: ModelGenerateOptions): Promise<ModelResponse>;
}

export interface ApprovalRequest {
  opId: string;
  runId: string;
  turn: number;
  callId: string;
  toolName: string;
  arguments: JsonObject;
  identity: RunIdentity;
  reason?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  decidedBy?: string;
}

export type ExecutionStepKind = "model" | "tool" | "approval";

export interface ExecutionStepContext {
  opId: string;
  runId: string;
  turn: number;
  kind: ExecutionStepKind;
  stateSnapshot?: RunState;
}

export interface ExecutionAdapter {
  readonly id: string;
  executeStep<T>(ctx: ExecutionStepContext, fn: () => Promise<T>): Promise<T>;
  awaitApproval(ctx: ExecutionStepContext, request: ApprovalRequest): Promise<ApprovalDecision>;
  onStateTransition?(state: RunState): Promise<void> | void;
}
