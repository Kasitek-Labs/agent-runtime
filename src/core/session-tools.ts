import {
  HandoffSignal,
  type AgentDefinition,
  type AgentMessage,
  type AgentSessionHandle,
  type AgentSessionMode,
  type AgentSessionPort,
  type AgentSessionStatus,
  type ContextFork,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
} from "../contracts/index.js";

function endpoint(sessionId: string, agentId: string, kind: "agent" | "user" | "system") {
  return { sessionId, agentId, kind };
}

function taskMessage(
  parentSessionId: string,
  agentId: string,
  content: string,
  id: string,
): AgentMessage {
  return {
    id,
    sessionId: parentSessionId,
    from: endpoint(parentSessionId, "parent", "agent"),
    to: endpoint(parentSessionId, agentId, "agent"),
    type: "task",
    content,
    createdAtMs: Date.now(),
  };
}

export interface SessionTaskToolOptions {
  port: AgentSessionPort;
  agentId: string;
  agent?: AgentDefinition;
  name?: string;
  description?: string;
  requiredGrants?: readonly string[];
  context?: ContextFork;
}

export function createSessionTaskTool(options: SessionTaskToolOptions): ToolDefinition {
  return {
    name: options.name ?? "delegate_task",
    source: "delegation",
    risk: "write",
    displayName: options.name ?? "delegate_task",
    description:
      options.description ??
      `Delegate a bounded task to ${options.agentId}. Returns the completed result.`,
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Task for the specialist." },
        context: {
          type: "object",
          description: "Optional context fork override.",
          additionalProperties: true,
        },
      },
      required: ["message"],
      additionalProperties: false,
    },
    ...(options.requiredGrants ? { requiredGrants: options.requiredGrants } : {}),
    async execute(args, ctx): Promise<JsonValue> {
      const content = typeof args.message === "string" ? args.message : "";
      if (!content.trim()) return { status: "Failed", error: "message is required" };
      const context =
        typeof args.context === "object" && args.context !== null && !Array.isArray(args.context)
          ? (args.context as unknown as ContextFork)
          : (options.context ?? { mode: "none" });
      const requestId = `session:${ctx.runId}:${ctx.turn}:${ctx.callId}`;
      const handle = await options.port.spawn({
        requestId,
        agentId: options.agentId,
        ...(options.agent ? { agent: options.agent } : {}),
        mode: "task",
        task: taskMessage(ctx.runId, options.agentId, content, requestId),
        context,
        parentSessionId: ctx.runId,
        identity: ctx.identity,
        ...(ctx.threadId !== undefined ? { metadata: { threadId: ctx.threadId } } : {}),
      });
      const outcome = await handle.wait({ for: "completion", timeoutMs: 10 * 60_000 });
      if (!("status" in outcome)) {
        return { status: "Failed", sessionId: handle.descriptor.sessionId, error: "No outcome" };
      }
      if (outcome.status === "Completed") {
        await handle.close();
        return {
          status: "Completed",
          sessionId: handle.descriptor.sessionId,
          output: outcome.output,
          counters: outcome.counters as unknown as JsonObject,
        };
      }
      if (outcome.status === "Paused" || outcome.status === "Waiting") {
        return {
          status: outcome.status,
          sessionId: handle.descriptor.sessionId,
          reason: outcome.status === "Paused" ? outcome.reason : "approval",
        };
      }
      if (outcome.status === "Handoff") {
        return {
          status: "Handoff",
          sessionId: handle.descriptor.sessionId,
          toAgentId: outcome.toAgentId,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      if (outcome.status === "Cancelled") {
        await handle.close();
        return { status: "Cancelled", sessionId: handle.descriptor.sessionId, reason: outcome.reason };
      }
      await handle.close();
      return {
        status: "Failed",
        sessionId: handle.descriptor.sessionId,
        error: outcome.error,
      };
    },
  };
}

export function createAskParentTool(): ToolDefinition {
  return {
    name: "ask_parent",
    description: "Ask the parent agent a question and wait for its answer.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<JsonValue> {
      if (!ctx.askParent) return { answer: null, error: "No parent session is available" };
      const question = typeof args.question === "string" ? args.question : "";
      if (!question.trim()) return { answer: null, error: "question is required" };
      return { answer: await ctx.askParent(question) };
    },
  };
}

export interface SessionToolSetOptions {
  port: AgentSessionPort;
}

async function attach(port: AgentSessionPort, sessionId: unknown): Promise<AgentSessionHandle> {
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("sessionId is required");
  }
  return port.attach(sessionId);
}

export function createSessionTools(options: SessionToolSetOptions): ToolDefinition[] {
  return [
    {
      name: "session_send",
      description: "Send a follow-up message to a running specialist session.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          message: { type: "string" },
        },
        required: ["sessionId", "message"],
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const handle = await attach(options.port, args.sessionId);
        const text = typeof args.message === "string" ? args.message : "";
        await handle.send({
          id: crypto.randomUUID(),
          sessionId: handle.descriptor.sessionId,
          from: endpoint(ctx.runId, "parent", "agent"),
          to: endpoint(handle.descriptor.sessionId, handle.descriptor.agentId, "agent"),
          type: "message",
          content: text,
          createdAtMs: Date.now(),
        });
        return { sessionId: handle.descriptor.sessionId, status: handle.descriptor.status };
      },
    },
    {
      name: "session_steer",
      description: "Interrupt and steer a running specialist session.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          message: { type: "string" },
        },
        required: ["sessionId", "message"],
        additionalProperties: false,
      },
      async execute(args) {
        const handle = await attach(options.port, args.sessionId);
        await handle.steer(typeof args.message === "string" ? args.message : "");
        return { sessionId: handle.descriptor.sessionId, status: handle.descriptor.status };
      },
    },
    {
      name: "session_wait",
      description: "Wait for the next message or completion from a specialist session.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          for: { type: "string", enum: ["message", "completion"] },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args) {
        const handle = await attach(options.port, args.sessionId);
        const result = await handle.wait({
          for: args.for === "completion" ? "completion" : "message",
        });
        return result as unknown as JsonValue;
      },
    },
    {
      name: "session_status",
      description: "Return the status and metadata of a specialist session.",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args) {
        const handle = await attach(options.port, args.sessionId);
        return handle.descriptor as unknown as JsonValue;
      },
    },
    {
      name: "session_answer",
      description: "Answer a pending question from a specialist session.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          questionId: { type: "string" },
          answer: { type: "string" },
        },
        required: ["sessionId", "questionId", "answer"],
        additionalProperties: false,
      },
      async execute(args): Promise<JsonValue> {
        const handle = await attach(options.port, args.sessionId);
        if (typeof args.questionId !== "string" || typeof args.answer !== "string") {
          return { answered: false, error: "questionId and answer are required" };
        }
        await handle.answer(args.questionId, args.answer);
        return { answered: true, sessionId: handle.descriptor.sessionId };
      },
    },
    {
      name: "session_close",
      description: "Close a specialist session and release its resources.",
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      async execute(args) {
        const handle = await attach(options.port, args.sessionId);
        const id = handle.descriptor.sessionId;
        await handle.close();
        return { sessionId: id, status: "closed" as AgentSessionStatus };
      },
    },
  ];
}

export interface DelegateToolOptions {
  port: AgentSessionPort;
  agentId: string;
  agent?: AgentDefinition;
  name?: string;
  description?: string;
  requiredGrants?: readonly string[];
  context?: ContextFork;
}

export function createDelegateTool(options: DelegateToolOptions): ToolDefinition {
  const taskTool = createSessionTaskTool({
    port: options.port,
    agentId: options.agentId,
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.requiredGrants ? { requiredGrants: options.requiredGrants } : {}),
    ...(options.context ? { context: options.context } : {}),
  });
  return {
    ...taskTool,
    name: options.name ?? "delegate",
    description:
      options.description ??
      `Delegate to ${options.agentId}. Use mode=task for one-shot work, mode=session for a persistent specialist, or mode=handoff to transfer ownership.`,
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["task", "session", "handoff"] },
        message: { type: "string" },
        sessionId: { type: "string" },
        context: { type: "object", additionalProperties: true },
      },
      required: ["mode", "message"],
      additionalProperties: false,
    },
    async execute(args, ctx): Promise<JsonValue> {
      const mode = args.mode === "session" || args.mode === "handoff" ? args.mode : "task";
      const text = typeof args.message === "string" ? args.message : "";
      if (!text.trim()) return { status: "Failed", error: "message is required" };
      if (mode === "task") {
        return taskTool.execute({ message: text, ...(args.context !== undefined ? { context: args.context } : {}) }, ctx);
      }
      const context =
        typeof args.context === "object" && args.context !== null && !Array.isArray(args.context)
          ? (args.context as unknown as ContextFork)
          : (options.context ?? { mode: "none" });
      if (mode === "handoff") {
        const request = {
          fromSessionId: ctx.runId,
          toAgentId: options.agentId,
          reason: text,
          context,
        };
        await options.port.handoff(request);
        throw new HandoffSignal(request);
      }
      if (typeof args.sessionId === "string" && args.sessionId) {
        const handle = await options.port.attach(args.sessionId);
        await handle.send({
          id: crypto.randomUUID(),
          sessionId: handle.descriptor.sessionId,
          from: { sessionId: ctx.runId, agentId: "parent", kind: "agent" },
          to: { sessionId: handle.descriptor.sessionId, agentId: handle.descriptor.agentId, kind: "agent" },
          type: "message",
          content: text,
          createdAtMs: Date.now(),
        });
        return { status: handle.descriptor.status, sessionId: handle.descriptor.sessionId };
      }
      const requestId = `session:${ctx.runId}:${ctx.turn}:${ctx.callId}:open`;
      const handle = await options.port.spawn({
        requestId,
        agentId: options.agentId,
        ...(options.agent ? { agent: options.agent } : {}),
        mode: "session",
        task: taskMessage(ctx.runId, options.agentId, text, `${requestId}:task`),
        context,
        parentSessionId: ctx.runId,
        identity: ctx.identity,
      });
      await handle.send(taskMessage(ctx.runId, options.agentId, text, `${requestId}:send`));
      return {
        status: handle.descriptor.status,
        sessionId: handle.descriptor.sessionId,
        mode: "session",
      };
    },
  };
}
