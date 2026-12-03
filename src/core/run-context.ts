import {
  RuntimeError,
  ValidationError,
  createInitialRunState,
  isTerminalStatus,
  transitionRunStatus,
  type AgentDefinition,
  type ExecutionAdapter,
  type JsonValue,
  type Message,
  type ModelProviderPort,
  type RunEvent,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunState,
  type RunStatus,
  type ToolDefinition,
  type UsageMetrics,
} from "../contracts/index.js";

export interface RunSession {
  readonly runId: string;
  readonly agent: AgentDefinition;
  readonly identity: RunIdentity;
  readonly model: ModelProviderPort;
  readonly executionAdapter: ExecutionAdapter;
  toolMap: ReadonlyMap<string, ToolDefinition>;
  readonly signal?: AbortSignal;
  readonly state: RunState;
  emit(event: RunEvent): void;
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function validateAgentDefinition(agent: AgentDefinition): Map<string, ToolDefinition> {
  if (!agent.id || !agent.id.trim()) {
    throw new ValidationError("AgentDefinition.id must be a non-empty string");
  }
  if (!agent.model?.model || !agent.model.model.trim()) {
    throw new ValidationError("AgentDefinition.model.model must be a non-empty string");
  }
  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of agent.tools ?? []) {
    if (!tool.name || !tool.name.trim()) {
      throw new ValidationError("ToolDefinition.name must be a non-empty string");
    }
    if (toolMap.has(tool.name)) {
      throw new ValidationError(`Duplicate tool name "${tool.name}" in AgentDefinition`);
    }
    toolMap.set(tool.name, tool);
  }
  return toolMap;
}

export function buildInitialMessages(input: RunInput): Message[] {
  const messages: Message[] = input.messages ? structuredClone([...input.messages]) : [];
  if (input.prompt !== undefined) {
    messages.push({ role: "user", content: input.prompt });
  }
  if (messages.length === 0) {
    throw new ValidationError("RunInput must provide either a prompt or at least one message");
  }
  return messages;
}

export function createRunSession(params: {
  runId: string;
  agent: AgentDefinition;
  identity: RunIdentity;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  toolMap?: ReadonlyMap<string, ToolDefinition>;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  resumeFromState?: RunState;
}): RunSession {
  const state = params.resumeFromState
    ? structuredClone(params.resumeFromState)
    : createInitialRunState(params.runId, []);

  return {
    runId: params.runId,
    agent: params.agent,
    identity: params.identity,
    model: params.model,
    executionAdapter: params.executionAdapter,
    toolMap: params.toolMap ?? new Map(),
    signal: params.signal,
    state,
    emit(event) {
      params.onEvent?.(event);
    },
  };
}

export async function setRunStatus(session: RunSession, to: RunStatus): Promise<void> {
  if (isTerminalStatus(session.state.status)) {
    return;
  }
  const from = session.state.status;
  session.state.status = transitionRunStatus(from, to);
  await session.executionAdapter.onStateTransition?.(structuredClone(session.state));
  session.emit({
    type: "state.transition",
    runId: session.runId,
    from,
    to,
    turn: session.state.turn,
  });
}

export function recordToolResult(
  session: RunSession,
  callId: string,
  toolName: string,
  result: JsonValue,
  isError: boolean,
): void {
  session.state.messages.push({
    role: "tool",
    callId,
    toolName,
    content: result,
    isError,
  });
  session.emit({
    type: "tool.completed",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    result,
    isError,
  });
}

export function recordApprovalDenial(
  session: RunSession,
  callId: string,
  toolName: string,
  reason: string,
): void {
  session.emit({
    type: "tool.denied",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    reason,
  });
  session.state.messages.push({
    role: "tool",
    callId,
    toolName,
    content: { error: "Approval denied", reason },
    isError: true,
  });
}

export function recordModelUsage(session: RunSession, usage: UsageMetrics): void {
  const { counters } = session.state;
  counters.turns += 1;
  counters.inputTokens += usage.inputTokens;
  counters.outputTokens += usage.outputTokens;
  counters.totalTokens += usage.totalTokens;
  counters.cachedInputTokens += usage.cachedInputTokens ?? 0;
  counters.costUsd += usage.costUsd ?? 0;
}

export async function settleCancelled(session: RunSession, reason: string): Promise<RunOutcome> {
  if (!isTerminalStatus(session.state.status)) {
    session.state.pendingApproval = undefined;
    await setRunStatus(session, "Cancelled");
    session.emit({
      type: "run.cancelled",
      runId: session.runId,
      reason,
      counters: structuredClone(session.state.counters),
    });
  }
  return {
    status: "Cancelled",
    runId: session.runId,
    reason,
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settleFailed(session: RunSession, err: unknown): Promise<RunOutcome> {
  const code = err instanceof RuntimeError ? err.code : "TERMINAL_RUN_ERROR";
  const message = toErrorMessage(err);
  const retryable = err instanceof RuntimeError ? err.retryable : false;

  if (!isTerminalStatus(session.state.status)) {
    session.state.pendingApproval = undefined;
    session.state.error = { code, message };
    await setRunStatus(session, "Failed");
    session.emit({
      type: "run.failed",
      runId: session.runId,
      code,
      message,
      counters: structuredClone(session.state.counters),
    });
  }
  return {
    status: "Failed",
    runId: session.runId,
    error: { code, message, retryable },
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settleCompleted(session: RunSession, output: string): Promise<RunOutcome> {
  session.state.finalOutput = output;
  await setRunStatus(session, "Completed");
  session.emit({
    type: "run.completed",
    runId: session.runId,
    output,
    counters: structuredClone(session.state.counters),
  });
  return {
    status: "Completed",
    runId: session.runId,
    output,
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}
