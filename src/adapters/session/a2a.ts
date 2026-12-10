import {
  createInitialRunState,
  type AgentMessage,
  type AgentSessionDescriptor,
  type AgentSessionHandle,
  type AgentSessionPort,
  type AgentSessionStatus,
  type ApprovalDecision,
  type ArtifactRef,
  type ContextFork,
  type HandoffRequest,
  type HandoffResult,
  type RunEvent,
  type RunIdentity,
  type RunOutcome,
  type SpawnRequest,
  type WaitOptions,
} from "../../contracts/index.js";

export type A2ATaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "failed"
  | "canceled";

export interface A2AMessagePart {
  text?: string;
}

export interface A2AMessage {
  messageId?: string;
  role?: string;
  parts?: readonly A2AMessagePart[];
}

export interface A2ATask {
  id: string;
  state: A2ATaskState;
  messages?: readonly A2AMessage[];
  artifacts?: readonly ArtifactRef[];
  error?: string;
}

export interface A2ATransport {
  sendMessage(
    agentId: string,
    message: { text: string },
    taskId?: string,
  ): Promise<{ taskId: string; sessionId?: string }>;
  getTask(taskId: string): Promise<A2ATask>;
  cancelTask(taskId: string): Promise<void>;
  listTasks?(): Promise<readonly A2ATask[]>;
}

export interface A2AAgentSessionPortOptions {
  transport: A2ATransport;
  identity: RunIdentity;
  onEvent?: (event: RunEvent) => void;
  pollIntervalMs?: number;
}

function taskStatus(state: A2ATaskState): AgentSessionStatus {
  switch (state) {
    case "submitted":
    case "working":
      return "running";
    case "input-required":
      return "waiting";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "canceled":
      return "cancelled";
  }
}

function messageText(message: A2AMessage): string {
  return (message.parts ?? []).map((part) => part.text ?? "").join("");
}

export class A2AAgentSessionHandle implements AgentSessionHandle {
  descriptor: AgentSessionDescriptor;
  private readonly taskId: string;
  private readonly port: A2AAgentSessionPort;
  private cursor = 0;

  constructor(port: A2AAgentSessionPort, descriptor: AgentSessionDescriptor, taskId: string) {
    this.port = port;
    this.descriptor = descriptor;
    this.taskId = taskId;
  }

  private endpoint(kind: "agent" | "user" | "system") {
    return {
      sessionId: this.descriptor.sessionId,
      agentId: this.descriptor.agentId,
      kind,
    };
  }

  private toAgentMessage(message: A2AMessage, artifacts?: readonly ArtifactRef[]): AgentMessage {
    return {
      id: message.messageId ?? crypto.randomUUID(),
      sessionId: this.descriptor.sessionId,
      from: { sessionId: this.descriptor.sessionId, agentId: this.descriptor.agentId, kind: "agent" },
      to: { sessionId: this.descriptor.sessionId, agentId: "parent", kind: "agent" },
      type: "message",
      content: messageText(message),
      createdAtMs: Date.now(),
      ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    };
  }

  private async refresh(): Promise<A2ATask> {
    const task = await this.port.transport.getTask(this.taskId);
    this.descriptor.status = taskStatus(task.state);
    this.descriptor.updatedAtMs = Date.now();
    return task;
  }

  async send(message: AgentMessage): Promise<void> {
    await this.port.transport.sendMessage(this.descriptor.agentId, { text: message.content }, this.taskId);
    this.descriptor.status = "running";
  }

  async steer(text: string): Promise<void> {
    await this.port.transport.sendMessage(this.descriptor.agentId, { text }, this.taskId);
    this.descriptor.status = "running";
  }

  async ask(question: string, timeoutMs = 30_000): Promise<AgentMessage> {
    await this.steer(question);
    const result = await this.wait({ for: "message", timeoutMs });
    if ("type" in result) return result;
    return this.toAgentMessage({ parts: [{ text: "No response" }] });
  }

  async answer(_questionId: string, answer: string): Promise<void> {
    await this.steer(answer);
  }

  async wait(options: WaitOptions = {}): Promise<AgentMessage | RunOutcome> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const task = await this.refresh();
      const messages = task.messages ?? [];
      if (options.for === "completion") {
        const terminal = this.outcome(task);
        if (terminal) return terminal;
      } else if (messages.length > this.cursor) {
        const next = messages[this.cursor]!;
        this.cursor += 1;
        return this.toAgentMessage(next, task.artifacts);
      } else if (task.state === "completed" || task.state === "failed" || task.state === "canceled") {
        return this.outcome(task)!;
      }
      await new Promise((resolve) => setTimeout(resolve, this.port.pollIntervalMs));
    }
    throw new Error(`A2A session ${this.descriptor.sessionId} timed out`);
  }

  async poll(): Promise<readonly AgentMessage[]> {
    const task = await this.refresh();
    const messages = task.messages ?? [];
    const out = messages.slice(this.cursor).map((message) => this.toAgentMessage(message, task.artifacts));
    this.cursor = messages.length;
    return out;
  }

  async resume(_decision?: ApprovalDecision): Promise<void> {
    await this.steer("continue");
  }

  async restart(): Promise<void> {
    await this.steer("restart");
  }

  async cancel(reason = "Session cancelled"): Promise<void> {
    await this.port.transport.cancelTask(this.taskId);
    this.descriptor.status = "cancelled";
    this.port.emit({ type: "session.status", runId: this.taskId, sessionId: this.descriptor.sessionId, status: "cancelled" });
  }

  async close(): Promise<void> {
    try {
      await this.port.transport.cancelTask(this.taskId);
    } finally {
      this.descriptor.status = "closed";
      this.port.emit({ type: "session.closed", runId: this.taskId, sessionId: this.descriptor.sessionId });
    }
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    return this.port.handoff(request);
  }

  private outcome(task: A2ATask): RunOutcome | undefined {
    const state = createInitialRunState(this.taskId, []);
    const counters = state.counters;
    if (task.state === "completed") {
      const messages = task.messages ?? [];
      return {
        status: "Completed",
        runId: this.taskId,
        output: messages.length > 0 ? messageText(messages[messages.length - 1]!) : "",
        finishReason: "stop",
        counters,
        state,
      };
    }
    if (task.state === "failed") {
      return {
        status: "Failed",
        runId: this.taskId,
        error: { code: "A2A_TASK_FAILED", message: task.error ?? "Remote task failed", retryable: false },
        counters,
        state,
      };
    }
    if (task.state === "canceled") {
      return { status: "Cancelled", runId: this.taskId, reason: "Remote task canceled", counters, state };
    }
    return undefined;
  }
}

/**
 * @experimental Session transport over the A2A protocol. The wire mapping may
 * change in a minor release; pin exact versions if you depend on it.
 */
export class A2AAgentSessionPort implements AgentSessionPort {
  readonly transport: A2ATransport;
  readonly pollIntervalMs: number;
  private readonly identity: RunIdentity;
  private readonly onEvent?: (event: RunEvent) => void;
  private readonly sessions = new Map<string, A2AAgentSessionHandle>();

  constructor(options: A2AAgentSessionPortOptions) {
    this.transport = options.transport;
    this.identity = options.identity;
    this.onEvent = options.onEvent;
    this.pollIntervalMs = options.pollIntervalMs ?? 50;
  }

  emit(event: RunEvent): void {
    this.onEvent?.(event);
  }

  async spawn(request: SpawnRequest): Promise<AgentSessionHandle> {
    const result = await this.transport.sendMessage(request.agentId, { text: request.task.content });
    const sessionId = result.sessionId ?? result.taskId;
    const now = Date.now();
    const descriptor: AgentSessionDescriptor = {
      sessionId,
      rootSessionId: request.rootSessionId ?? sessionId,
      ...(request.parentSessionId !== undefined ? { parentSessionId: request.parentSessionId } : {}),
      agentId: request.agentId,
      mode: request.mode,
      status: "running",
      depth: request.depth ?? 0,
      runId: result.taskId,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const handle = new A2AAgentSessionHandle(this, descriptor, result.taskId);
    this.sessions.set(sessionId, handle);
    this.emit({
      type: "session.spawned",
      runId: result.taskId,
      rootSessionId: descriptor.rootSessionId,
      sessionId,
      ...(descriptor.parentSessionId !== undefined ? { parentSessionId: descriptor.parentSessionId } : {}),
      agentId: request.agentId,
      mode: request.mode,
      depth: descriptor.depth,
    });
    return handle;
  }

  async attach(sessionId: string): Promise<AgentSessionHandle> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const task = await this.transport.getTask(sessionId);
    const now = Date.now();
    const descriptor: AgentSessionDescriptor = {
      sessionId,
      rootSessionId: sessionId,
      agentId: "remote",
      mode: "session",
      status: taskStatus(task.state),
      depth: 0,
      runId: task.id,
      createdAtMs: now,
      updatedAtMs: now,
    };
    const handle = new A2AAgentSessionHandle(this, descriptor, task.id);
    this.sessions.set(sessionId, handle);
    return handle;
  }

  async list(): Promise<readonly AgentSessionDescriptor[]> {
    const tasks = this.transport.listTasks ? await this.transport.listTasks() : [];
    return tasks.map((task) => ({
      sessionId: task.id,
      rootSessionId: task.id,
      agentId: "remote",
      mode: "session" as const,
      status: taskStatus(task.state),
      depth: 0,
      runId: task.id,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    }));
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    return {
      handoffId: crypto.randomUUID(),
      from: { sessionId: request.fromSessionId, agentId: "remote", kind: "agent" },
      to: { sessionId: request.fromSessionId, agentId: request.toAgentId, kind: "agent" },
      context: request.context,
    };
  }

  async close(sessionId: string): Promise<void> {
    const handle = this.sessions.get(sessionId);
    if (handle) await handle.close();
    else await this.transport.cancelTask(sessionId);
  }
}

/** @experimental See {@link A2AAgentSessionPort}. */
export function createA2AAgentSessionPort(
  options: A2AAgentSessionPortOptions,
): A2AAgentSessionPort {
  return new A2AAgentSessionPort(options);
}
