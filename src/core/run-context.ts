import {
  RuntimeError,
  ValidationError,
  createInitialRunState,
  isTerminalStatus,
  transitionRunStatus,
  type AgentDefinition,
  type DelegationPort,
  type ExecutionAdapter,
  type FollowUpResult,
  type JsonObject,
  type JsonValue,
  type KnowledgePort,
  type MemoryPort,
  type Message,
  type ModelProviderPort,
  type RunEvent,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunState,
  type RunStatus,
  type SteerResult,
  type TelemetrySink,
  type TelemetrySpan,
  type ToolCallRequest,
  type ToolDefinition,
  type UsageMetrics,
} from "../contracts/index.js";
import { createSecretRedactor, type SecretRedactor } from "../policy/index.js";
import { buildSteerOpId } from "./op-id.js";

export class SteerInterruptSignal extends Error {
  constructor() {
    super("Step interrupted by steering");
    this.name = "SteerInterruptSignal";
  }
}

export interface RunSession {
  readonly runId: string;
  readonly agent: AgentDefinition;
  readonly identity: RunIdentity;
  readonly model: ModelProviderPort;
  readonly executionAdapter: ExecutionAdapter;
  readonly memory?: MemoryPort;
  readonly knowledge?: KnowledgePort;
  readonly telemetry?: TelemetrySink;
  readonly redactor: SecretRedactor;
  delegate?: DelegationPort;
  toolMap: ReadonlyMap<string, ToolDefinition>;
  readonly signal: AbortSignal;
  readonly runAbortController: AbortController;
  stepAbortController?: AbortController;
  readonly state: RunState;
  readonly pendingSteers: string[];
  readonly pendingFollowUps: string[];
  steerSeq: number;
  settlingTerminal: boolean;
  emit(event: RunEvent): void;
  steer(message: string): Promise<SteerResult>;
  followUp(message: string): Promise<FollowUpResult>;
  cancel(reason?: string): void;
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

function createLinkedRunController(externalSignal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener(
        "abort",
        () => {
          controller.abort(externalSignal.reason);
        },
        { once: true },
      );
    }
  }
  return controller;
}

export function createStepSignal(session: RunSession): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const stepController = new AbortController();
  session.stepAbortController = stepController;

  const onRunAbort = () => {
    stepController.abort(session.signal.reason);
  };
  if (session.signal.aborted) {
    stepController.abort(session.signal.reason);
  } else {
    session.signal.addEventListener("abort", onRunAbort, { once: true });
  }

  return {
    signal: stepController.signal,
    cleanup: () => {
      session.signal.removeEventListener("abort", onRunAbort);
      if (session.stepAbortController === stepController) {
        session.stepAbortController = undefined;
      }
    },
  };
}

export function createRunSession(params: {
  runId: string;
  agent: AgentDefinition;
  identity: RunIdentity;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  memory?: MemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  toolMap?: ReadonlyMap<string, ToolDefinition>;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  resumeFromState?: RunState;
}): RunSession {
  const state = params.resumeFromState
    ? structuredClone(params.resumeFromState)
    : createInitialRunState(params.runId, []);
  const runAbortController = createLinkedRunController(params.signal);
  const redactor = createSecretRedactor(params.agent.redaction);

  const session: RunSession = {
    runId: params.runId,
    agent: params.agent,
    identity: params.identity,
    model: params.model,
    executionAdapter: params.executionAdapter,
    memory: params.memory,
    knowledge: params.knowledge,
    telemetry: params.telemetry,
    redactor,
    toolMap: params.toolMap ?? new Map(),
    signal: runAbortController.signal,
    runAbortController,
    state,
    pendingSteers: [],
    pendingFollowUps: [],
    steerSeq: 0,
    settlingTerminal: false,
    emit(event) {
      params.onEvent?.(event);
    },
    async steer(message: string): Promise<SteerResult> {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return {
          accepted: false,
          reason: "Run has already terminated",
          status: session.state.status,
        };
      }
      if (!message || !message.trim()) {
        return {
          accepted: false,
          reason: "Steering message must be non-empty",
          status: session.state.status,
        };
      }
      session.pendingSteers.push(message);
      session.stepAbortController?.abort(new SteerInterruptSignal());
      return {
        accepted: true,
        status: session.state.status,
      };
    },
    async followUp(message: string): Promise<FollowUpResult> {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return {
          accepted: false,
          reason: "Run has already terminated",
          queueLength: 0,
          status: session.state.status,
        };
      }
      if (!message || !message.trim()) {
        return {
          accepted: false,
          reason: "Follow-up message must be non-empty",
          queueLength: session.pendingFollowUps.length,
          status: session.state.status,
        };
      }
      session.pendingFollowUps.push(message);
      const queueLength = session.pendingFollowUps.length;
      session.emit({
        type: "run.followup_queued",
        runId: session.runId,
        message: session.redactor.redactString(message),
        queueLength,
      });
      return {
        accepted: true,
        queueLength,
        status: session.state.status,
      };
    },
    cancel(reason = "Run cancelled via RunHandle") {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return;
      }
      session.runAbortController.abort(reason);
    },
  };

  return session;
}

export function startTelemetrySpan(
  session: RunSession,
  name: string,
  attributes?: JsonObject,
): TelemetrySpan {
  const span = session.telemetry?.onSpanStart?.(name, attributes);
  return span ?? { end: () => {} };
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
  const scrubbed = session.redactor.redactJson(result);
  session.state.messages.push({
    role: "tool",
    callId,
    toolName,
    content: scrubbed,
    isError,
  });
  session.emit({
    type: "tool.completed",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    result: scrubbed,
    isError,
  });
}

export function recordApprovalDenial(
  session: RunSession,
  callId: string,
  toolName: string,
  reason: string,
): void {
  const cleanReason = session.redactor.redactString(reason);
  session.emit({
    type: "tool.denied",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    reason: cleanReason,
  });
  session.state.messages.push({
    role: "tool",
    callId,
    toolName,
    content: { error: "Approval denied", reason: cleanReason },
    isError: true,
  });
}

export async function flushPendingSteers(
  session: RunSession,
  unexecutedToolCalls: readonly ToolCallRequest[] = [],
): Promise<boolean> {
  if (session.pendingSteers.length === 0) {
    return false;
  }
  session.state.pendingApproval = undefined;

  const existingToolCallIds = new Set<string>();
  const lastAssistantIdx = [...session.state.messages]
    .reverse()
    .findIndex((m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0);
  if (lastAssistantIdx !== -1) {
    const absIdx = session.state.messages.length - 1 - lastAssistantIdx;
    for (let i = absIdx + 1; i < session.state.messages.length; i += 1) {
      const m = session.state.messages[i]!;
      if (m.role === "tool") existingToolCallIds.add(m.callId);
    }
  }

  const skippedCallIds: string[] = [];
  for (const tc of unexecutedToolCalls) {
    if (!existingToolCallIds.has(tc.callId)) {
      skippedCallIds.push(tc.callId);
      recordToolResult(
        session,
        tc.callId,
        tc.name,
        { skipped: true, reason: "Redirected by steering" },
        true,
      );
    }
  }

  while (session.pendingSteers.length > 0) {
    const rawMsg = session.pendingSteers.shift()!;
    const cleanMsg = session.redactor.redactString(rawMsg);
    session.steerSeq += 1;
    const opId = buildSteerOpId(session.runId, session.state.turn, session.steerSeq);
    const committedMsg = await session.executionAdapter.executeStep<string>(
      {
        opId,
        runId: session.runId,
        turn: session.state.turn,
        kind: "steer",
        stateSnapshot: structuredClone(session.state),
      },
      async () => cleanMsg,
    );
    session.state.messages.push({ role: "user", content: committedMsg });
    session.emit({
      type: "run.steered",
      runId: session.runId,
      turn: session.state.turn,
      message: committedMsg,
      skippedCallIds: skippedCallIds.splice(0),
    });
  }

  if (session.state.status !== "BuildingContext" && !isTerminalStatus(session.state.status)) {
    await setRunStatus(session, "BuildingContext");
  }
  return true;
}

export function recordModelUsage(session: RunSession, usage: UsageMetrics): void {
  const { counters } = session.state;
  counters.turns += 1;
  counters.inputTokens += usage.inputTokens;
  counters.outputTokens += usage.outputTokens;
  counters.totalTokens += usage.totalTokens;
  counters.cachedInputTokens += usage.cachedInputTokens ?? 0;
  counters.costUsd += usage.costUsd ?? 0;
  session.telemetry?.onMetric?.("runtime.turn.total_tokens", usage.totalTokens, {
    runId: session.runId,
    turn: session.state.turn,
  });
}

export async function settleCancelled(session: RunSession, reason: string): Promise<RunOutcome> {
  session.settlingTerminal = true;
  const cleanReason = session.redactor.redactString(reason);
  if (!isTerminalStatus(session.state.status)) {
    session.state.pendingApproval = undefined;
    await setRunStatus(session, "Cancelled");
    session.emit({
      type: "run.cancelled",
      runId: session.runId,
      reason: cleanReason,
      counters: structuredClone(session.state.counters),
    });
  }
  return {
    status: "Cancelled",
    runId: session.runId,
    reason: cleanReason,
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settleFailed(session: RunSession, err: unknown): Promise<RunOutcome> {
  session.settlingTerminal = true;
  const code = err instanceof RuntimeError ? err.code : "TERMINAL_RUN_ERROR";
  const message = session.redactor.redactString(toErrorMessage(err));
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
  session.settlingTerminal = true;
  const cleanOutput = session.redactor.redactString(output);
  session.state.finalOutput = cleanOutput;
  await setRunStatus(session, "Completed");

  if (session.memory) {
    await session.memory.write({
      runId: session.runId,
      tenantId: session.identity.tenantId,
      principalId: session.identity.principalId,
      key: "final_output",
      content: cleanOutput,
    });
  }

  session.emit({
    type: "run.completed",
    runId: session.runId,
    output: cleanOutput,
    counters: structuredClone(session.state.counters),
  });
  return {
    status: "Completed",
    runId: session.runId,
    output: cleanOutput,
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}
