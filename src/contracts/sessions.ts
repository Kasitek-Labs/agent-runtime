import type { ApprovalDecision } from "./ports.js";
import type { RunOutcome, RunEvent } from "./events.js";
import type { RunState } from "./lifecycle.js";
import type { AgentDefinition } from "./ports.js";
import type {
  AgentEndpoint,
  AgentMessage,
  AgentSessionMode,
  AgentSessionStatus,
  ContextFork,
  HandoffRequest,
  HandoffResult,
} from "./orchestration.js";
import type { JsonObject, RunCounters, RunIdentity } from "./types.js";





export interface SpawnRequest {
  agentId: string;
  /** Stable id for replay/idempotent spawn. */
  requestId?: string;
  /** Embedded/local use. Server-backed ports resolve by agentId instead. */
  agent?: AgentDefinition;
  mode: AgentSessionMode;
  task: AgentMessage;
  /** Defaults to `none` for task mode and `summary` for session mode. */
  context?: ContextFork;
  parentSessionId?: string;
  rootSessionId?: string;
  depth?: number;
  identity?: RunIdentity;
  grants?: readonly string[];
  metadata?: JsonObject;
}

export interface AgentSessionDescriptor {
  sessionId: string;
  rootSessionId: string;
  parentSessionId?: string;
  agentId: string;
  agentVersion?: string;
  mode: AgentSessionMode;
  status: AgentSessionStatus;
  depth: number;
  runId?: string;
  spawnOpId?: string;
  closeOpId?: string;
  crashedOpId?: string;
  restartCount?: number;
  reservedTokens?: number;
  metrics?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
    durationMs: number;
    messages: number;
  };
  createdAtMs: number;
  updatedAtMs: number;
  labels?: JsonObject;
}

export interface WaitOptions {
  for?: "message" | "completion";
  timeoutMs?: number;
}

export interface AgentSessionHandle {
  readonly descriptor: AgentSessionDescriptor;
  send(message: AgentMessage): Promise<void>;
  steer(message: string): Promise<void>;
  ask(question: string, timeoutMs?: number): Promise<AgentMessage>;
  answer(questionId: string, answer: string): Promise<void>;
  wait(options?: WaitOptions): Promise<AgentMessage | RunOutcome>;
  poll(): Promise<readonly AgentMessage[]>;
  resume(decision?: ApprovalDecision): Promise<void>;
  restart(): Promise<void>;
  cancel(reason?: string): Promise<void>;
  close(): Promise<void>;
  handoff(request: HandoffRequest): Promise<HandoffResult>;
}

export interface AgentSessionPort {
  spawn(request: SpawnRequest): Promise<AgentSessionHandle>;
  attach(sessionId: string): Promise<AgentSessionHandle>;
  list(filter?: {
    rootSessionId?: string;
    parentSessionId?: string;
    status?: AgentSessionStatus;
  }): Promise<readonly AgentSessionDescriptor[]>;
  handoff(request: HandoffRequest): Promise<HandoffResult>;
  close(sessionId: string): Promise<void>;
}




export interface AgentSessionStore {
  create(descriptor: AgentSessionDescriptor): Promise<void>;
  get(sessionId: string): Promise<AgentSessionDescriptor | undefined>;
  update(descriptor: AgentSessionDescriptor): Promise<void>;
  appendMessage(sessionId: string, message: AgentMessage): Promise<void>;
  listMessages(sessionId: string): Promise<readonly AgentMessage[]>;
  list(owner?: { rootSessionId?: string; parentSessionId?: string }): Promise<readonly AgentSessionDescriptor[]>;
  saveState(sessionId: string, state: RunState): Promise<void>;
  loadState(sessionId: string): Promise<RunState | undefined>;
  close(sessionId: string): Promise<void>;
}

export interface SessionEventSource {
  onEvent?: (event: RunEvent) => void;
}

export interface SessionRunResult {
  sessionId: string;
  runId: string;
  status: AgentSessionStatus;
  outcome?: RunOutcome;
  counters?: RunCounters;
}
