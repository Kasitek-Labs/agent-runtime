import type { RunOutcome, RunEvent } from "./events.js";
import type { RunState, RunStatus } from "./lifecycle.js";
import type {
  CompactionConfig,
  JsonObject,
  JsonSchema,
  JsonValue,
  KnowledgeQuery,
  KnowledgeSnippet,
  MemoryEntry,
  MemoryQuery,
  Message,
  ModelConfig,
  RedactionConfig,
  RunIdentity,
  RunInput,
  RunLimits,
  ToolCallRequest,
  UsageMetrics,
} from "./types.js";

export interface ToolExecutionContext {
  runId: string;
  turn: number;
  callId: string;
  identity: RunIdentity;
  signal: AbortSignal;
  delegate?: DelegationPort;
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
  compaction?: CompactionConfig;
  redaction?: RedactionConfig;
}

export interface ToolSchemaEntry {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ModelRequest {
  provider?: string;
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

export type ExecutionStepKind = "model" | "tool" | "approval" | "steer" | "child-run";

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

export interface MemoryPort {
  readonly id: string;
  read(query: MemoryQuery): Promise<readonly MemoryEntry[]>;
  write(entry: Omit<MemoryEntry, "id" | "createdAtMs">): Promise<MemoryEntry>;
}

export interface KnowledgePort {
  readonly id: string;
  retrieve(query: KnowledgeQuery): Promise<readonly KnowledgeSnippet[]>;
}

export interface TelemetrySpan {
  end(attributes?: JsonObject): void;
}

export interface TelemetrySink {
  onSpanStart?(name: string, attributes?: JsonObject): TelemetrySpan | void;
  onMetric?(name: string, value: number, attributes?: JsonObject): void;
}

export interface SteerResult {
  accepted: boolean;
  reason?: string;
  status: RunStatus;
}

export interface FollowUpResult {
  accepted: boolean;
  reason?: string;
  queueLength: number;
  status: RunStatus;
}

export interface RunHandle {
  readonly runId: string;
  readonly result: Promise<RunOutcome>;
  steer(message: string): Promise<SteerResult>;
  followUp(message: string): Promise<FollowUpResult>;
  cancel(reason?: string): void;
}

export interface RunStream extends AsyncIterable<RunEvent>, RunHandle {}

export interface StrategyExecutionContext {
  readonly runId: string;
  readonly agent: AgentDefinition;
  readonly identity: RunIdentity;
  readonly state: RunState;
  readonly signal?: AbortSignal;
  runNextLoopIteration(): Promise<RunOutcome | undefined>;
}

export interface ExecutionStrategy {
  readonly id: string;
  execute(ctx: StrategyExecutionContext): Promise<RunOutcome>;
}

export interface ChildRunRequest {
  parentRunId: string;
  parentTurn: number;
  agent: AgentDefinition;
  input: RunInput;
  identity: RunIdentity;
  signal?: AbortSignal;
}

export interface DelegationPort {
  runChild(request: ChildRunRequest): Promise<RunOutcome>;
}
