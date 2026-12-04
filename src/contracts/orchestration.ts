import { RuntimeError } from "./errors.js";
import type { RunState } from "./lifecycle.js";
import type { JsonObject, RunIdentity, RunInput } from "./types.js";

export interface AgentEndpoint {
  sessionId: string;
  agentId: string;
  kind: "agent" | "user" | "system";
}

export type ContextFork =
  | { mode: "none" }
  | { mode: "summary" }
  | { mode: "lastN"; turns: number }
  | { mode: "all" };

export interface HandoffTarget {
  agentId: string;
  version?: string;
  description: string;
  when?: string;
  context?: ContextFork;
  returnToParent?: boolean;
}

export interface HandoffRequest {
  fromSessionId: string;
  toAgentId: string;
  version?: string;
  reason?: string;
  context: ContextFork;
  returnToParent?: boolean;
  identity?: RunIdentity;
}

export interface HandoffResult {
  handoffId: string;
  from: AgentEndpoint;
  to: AgentEndpoint;
  context: ContextFork;
  state?: RunState;
  input?: RunInput;
}

export interface AgentSessionPolicy {
  maxDepth?: number;
  maxFanOut?: number;
  maxConcurrentSessions?: number;
  maxHandoffs?: number;
  maxMessageBytes?: number;
  maxMailbox?: number;
  reserveRatio?: number;
  reserveCapTokens?: number;
  allowedAgentIds?: readonly string[];
  allowCrossPrincipal?: boolean;
  delivery?: "next-turn" | "interrupt" | "manual";
}

export class HandoffSignal extends RuntimeError {
  readonly request: HandoffRequest;

  constructor(request: HandoffRequest) {
    super("HANDOFF_REQUESTED", `Handoff requested to ${request.toAgentId}`, {
      retryable: false,
      details: { toAgentId: request.toAgentId, fromSessionId: request.fromSessionId },
    });
    this.request = request;
  }
}

export type SessionMetadata = JsonObject;

export type AgentSessionMode = "task" | "session";
export type AgentSessionStatus =
  | "created"
  | "running"
  | "waiting"
  | "paused"
  | "idle"
  | "completed"
  | "failed"
  | "cancelled"
  | "closed";

export type AgentMessageType =
  | "task"
  | "message"
  | "progress"
  | "question"
  | "answer"
  | "result"
  | "handoff"
  | "error";

export interface ArtifactRef {
  id: string;
  uri?: string;
  mimeType?: string;
  bytes?: number;
}

export interface AgentMessage {
  id: string;
  sessionId: string;
  from: AgentEndpoint;
  to: AgentEndpoint;
  type: AgentMessageType;
  content: string;
  artifacts?: readonly ArtifactRef[];
  metadata?: JsonObject;
  createdAtMs: number;
  correlationId?: string;
  replyTo?: string;
  opId?: string;
  sequence?: number;
}

export class SessionLimitError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("SESSION_LIMIT_EXCEEDED", message, { retryable: false, details });
  }
}

export class HandoffLoopError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("HANDOFF_LOOP", message, { retryable: false, details });
  }
}

export class MailboxFullError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("MAILBOX_FULL", message, { retryable: false, details });
  }
}

export class UnknownSessionError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("UNKNOWN_SESSION", message, { retryable: false, details });
  }
}

export interface ConversationRouting {
  conversationId: string;
  activeAgentId: string;
  rootSessionId?: string;
  sessionId?: string;
  parentAgentId?: string;
}

export interface ConversationRecord extends ConversationRouting {
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ConversationStore {
  get(conversationId: string): Promise<ConversationRecord | undefined>;
  put(record: ConversationRecord): Promise<void>;
}
