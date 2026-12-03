import { assembleContext } from "../context/index.js";
import {
  ApprovalSuspensionSignal,
  BudgetExceededError,
  PolicyViolationError,
  ReplayCrashError,
  RunCancelledError,
  RuntimeError,
  TerminalRunError,
  ValidationError,
  createInitialRunState,
  isTerminalStatus,
  transitionRunStatus,
  type AgentDefinition,
  type ApprovalDecision,
  type ExecutionAdapter,
  type JsonValue,
  type Message,
  type ModelProviderPort,
  type ModelResponse,
  type RunEvent,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunState,
  type RunStatus,
  type ToolCallRequest,
  type ToolDefinition,
} from "../contracts/index.js";
import {
  assertNotAborted,
  authorizeTool,
  checkAccumulatedBudgets,
  checkPreTurnBudgets,
  checkToolCallBudget,
  filterAuthorizedTools,
  shouldRequireApproval,
  validateJsonSchema,
} from "../policy/index.js";
import { buildApprovalOpId, buildModelOpId, buildToolOpId } from "./op-id.js";

export interface ExecuteRunParams {
  agent: AgentDefinition;
  input: RunInput;
  identity: RunIdentity;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  resumeFromState?: RunState;
  approvalDecision?: ApprovalDecision;
}

function validateAgentDefinition(agent: AgentDefinition): Map<string, ToolDefinition> {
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

function buildInitialMessages(input: RunInput): Message[] {
  const messages: Message[] = input.messages ? structuredClone([...input.messages]) : [];
  if (input.prompt !== undefined) {
    messages.push({ role: "user", content: input.prompt });
  }
  if (messages.length === 0) {
    throw new ValidationError("RunInput must provide either a prompt or at least one message");
  }
  return messages;
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export async function executeAgentRun(params: ExecuteRunParams): Promise<RunOutcome> {
  const {
    agent,
    input,
    identity,
    model,
    executionAdapter,
    signal,
    onEvent,
    resumeFromState,
    approvalDecision,
  } = params;

  const runId = resumeFromState?.runId ?? input.runId ?? crypto.randomUUID();
  let state: RunState = resumeFromState
    ? structuredClone(resumeFromState)
    : createInitialRunState(runId, []);

  const emit = (event: RunEvent) => {
    onEvent?.(event);
  };

  const setStatus = async (to: RunStatus) => {
    if (isTerminalStatus(state.status)) {
      return;
    }
    const from = state.status;
    state.status = transitionRunStatus(from, to);
    await executionAdapter.onStateTransition?.(structuredClone(state));
    emit({ type: "state.transition", runId, from, to, turn: state.turn });
  };

  const settleCancelled = async (reason: string): Promise<RunOutcome> => {
    if (!isTerminalStatus(state.status)) {
      state.pendingApproval = undefined;
      await setStatus("Cancelled");
      emit({
        type: "run.cancelled",
        runId,
        reason,
        counters: structuredClone(state.counters),
      });
    }
    return {
      status: "Cancelled",
      runId,
      reason,
      counters: structuredClone(state.counters),
      state: structuredClone(state),
    };
  };

  const settleFailed = async (err: unknown): Promise<RunOutcome> => {
    const code = err instanceof RuntimeError ? err.code : "TERMINAL_RUN_ERROR";
    const message = toErrorMessage(err);
    const retryable = err instanceof RuntimeError ? err.retryable : false;
    if (!isTerminalStatus(state.status)) {
      state.pendingApproval = undefined;
      state.error = { code, message };
      await setStatus("Failed");
      emit({
        type: "run.failed",
        runId,
        code,
        message,
        counters: structuredClone(state.counters),
      });
    }
    return {
      status: "Failed",
      runId,
      error: { code, message, retryable },
      counters: structuredClone(state.counters),
      state: structuredClone(state),
    };
  };

  let toolMap: Map<string, ToolDefinition>;

  try {
    emit({
      type: "run.started",
      runId,
      agentId: agent.id,
      timestampMs: Date.now(),
    });

    toolMap = validateAgentDefinition(agent);
    assertNotAborted(signal);

    const executeAction = async (
      toolCall: ToolCallRequest,
      actionIndex: number,
      alreadyApproved = false,
    ): Promise<{ suspended?: RunOutcome; deniedBreak?: boolean }> => {
      assertNotAborted(signal);

      if (!alreadyApproved) {
        emit({
          type: "tool.requested",
          runId,
          turn: state.turn,
          callId: toolCall.callId,
          toolName: toolCall.name,
          arguments: toolCall.arguments,
        });
      }

      const tool = toolMap.get(toolCall.name);
      if (!tool) {
        const result: JsonValue = {
          error: `Unknown tool "${toolCall.name}"`,
        };
        state.messages.push({
          role: "tool",
          callId: toolCall.callId,
          toolName: toolCall.name,
          content: result,
          isError: true,
        });
        emit({
          type: "tool.completed",
          runId,
          turn: state.turn,
          callId: toolCall.callId,
          toolName: toolCall.name,
          result,
          isError: true,
        });
        return {};
      }

      const auth = authorizeTool(tool, identity);
      if (!auth.authorized) {
        const reason = auth.reason ?? "Tool not authorized";
        emit({
          type: "tool.denied",
          runId,
          turn: state.turn,
          callId: toolCall.callId,
          toolName: toolCall.name,
          reason,
        });
        if (agent.unauthorizedToolMode === "fail-run") {
          throw new PolicyViolationError(reason, {
            toolName: toolCall.name,
            missingGrants: auth.missingGrants,
          });
        }
        const result: JsonValue = { error: "Unauthorized", reason };
        state.messages.push({
          role: "tool",
          callId: toolCall.callId,
          toolName: toolCall.name,
          content: result,
          isError: true,
        });
        emit({
          type: "tool.completed",
          runId,
          turn: state.turn,
          callId: toolCall.callId,
          toolName: toolCall.name,
          result,
          isError: true,
        });
        return {};
      }

      const validation = validateJsonSchema(toolCall.arguments, tool.inputSchema);
      if (!validation.valid) {
        const result: JsonValue = {
          error: "Invalid tool arguments",
          issues: validation.issues.map((i) => ({ path: i.path, message: i.message })),
        };
        state.messages.push({
          role: "tool",
          callId: toolCall.callId,
          toolName: toolCall.name,
          content: result,
          isError: true,
        });
        emit({
          type: "tool.completed",
          runId,
          turn: state.turn,
          callId: toolCall.callId,
          toolName: toolCall.name,
          result,
          isError: true,
        });
        return {};
      }

      checkToolCallBudget(state.counters, agent.limits);

      if (!alreadyApproved && shouldRequireApproval(tool, toolCall.arguments, identity)) {
        const approvalOpId = buildApprovalOpId(runId, state.turn, actionIndex, toolCall.callId);
        const pending = {
          opId: approvalOpId,
          callId: toolCall.callId,
          toolName: toolCall.name,
          arguments: structuredClone(toolCall.arguments),
          actionIndex,
          turn: state.turn,
        };
        state.pendingApproval = pending;
        await setStatus("Waiting");

        let decision: ApprovalDecision;
        try {
          decision = await executionAdapter.awaitApproval(
            {
              opId: approvalOpId,
              runId,
              turn: state.turn,
              kind: "approval",
              stateSnapshot: structuredClone(state),
            },
            {
              opId: approvalOpId,
              runId,
              turn: state.turn,
              callId: toolCall.callId,
              toolName: toolCall.name,
              arguments: structuredClone(toolCall.arguments),
              identity,
            },
          );
        } catch (err) {
          if (err instanceof ApprovalSuspensionSignal) {
            emit({ type: "run.waiting", runId, pendingApproval: structuredClone(pending) });
            return {
              suspended: {
                status: "Waiting",
                runId,
                pendingApproval: structuredClone(pending),
                counters: structuredClone(state.counters),
                state: structuredClone(state),
              },
            };
          }
          throw err;
        }

        assertNotAborted(signal);
        state.pendingApproval = undefined;

        if (!decision.approved) {
          const reason = decision.reason ?? "Tool execution denied by reviewer";
          emit({
            type: "tool.denied",
            runId,
            turn: state.turn,
            callId: toolCall.callId,
            toolName: toolCall.name,
            reason,
          });
          state.messages.push({
            role: "tool",
            callId: toolCall.callId,
            toolName: toolCall.name,
            content: { error: "Approval denied", reason },
            isError: true,
          });
          await setStatus("BuildingContext");
          return { deniedBreak: true };
        }

        await setStatus("ExecutingActions");
      }

      const toolOpId = buildToolOpId(runId, state.turn, actionIndex, toolCall.callId);
      let result: JsonValue;
      let isError = false;
      try {
        result = await executionAdapter.executeStep<JsonValue>(
          {
            opId: toolOpId,
            runId,
            turn: state.turn,
            kind: "tool",
            stateSnapshot: structuredClone(state),
          },
          () =>
            tool.execute(structuredClone(toolCall.arguments), {
              runId,
              turn: state.turn,
              callId: toolCall.callId,
              identity,
              signal: signal ?? new AbortController().signal,
            }),
        );
      } catch (err) {
        if (
          err instanceof RunCancelledError ||
          err instanceof TerminalRunError ||
          err instanceof PolicyViolationError ||
          err instanceof BudgetExceededError ||
          err instanceof ReplayCrashError
        ) {
          throw err;
        }
        isError = true;
        result = { error: toErrorMessage(err) };
      }

      assertNotAborted(signal);

      state.counters.toolCalls += 1;
      state.messages.push({
        role: "tool",
        callId: toolCall.callId,
        toolName: toolCall.name,
        content: result,
        isError,
      });
      emit({
        type: "tool.completed",
        runId,
        turn: state.turn,
        callId: toolCall.callId,
        toolName: toolCall.name,
        result,
        isError,
      });
      return {};
    };

    const runActionBatch = async (
      toolCalls: readonly ToolCallRequest[],
      startIndex: number,
      firstAlreadyApproved: boolean,
    ): Promise<RunOutcome | undefined> => {
      for (let i = startIndex; i < toolCalls.length; i += 1) {
        const res = await executeAction(
          toolCalls[i]!,
          i,
          firstAlreadyApproved && i === startIndex,
        );
        if (res.suspended) {
          return res.suspended;
        }
        if (res.deniedBreak) {
          return undefined;
        }
      }
      if (state.status === "ExecutingActions") {
        await setStatus("BuildingContext");
      }
      return undefined;
    };

    // Handle resume from Waiting state
    if (resumeFromState) {
      if (state.status !== "Waiting" || !state.pendingApproval) {
        throw new ValidationError(
          `Cannot resume run "${runId}" from status "${state.status}" without pendingApproval`,
        );
      }
      const pending = state.pendingApproval;
      const decision: ApprovalDecision =
        approvalDecision ??
        (await executionAdapter.awaitApproval(
          {
            opId: pending.opId,
            runId,
            turn: pending.turn,
            kind: "approval",
            stateSnapshot: structuredClone(state),
          },
          {
            opId: pending.opId,
            runId,
            turn: pending.turn,
            callId: pending.callId,
            toolName: pending.toolName,
            arguments: pending.arguments,
            identity,
          },
        ));

      assertNotAborted(signal);
      state.pendingApproval = undefined;

      if (!decision.approved) {
        const reason = decision.reason ?? "Tool execution denied by reviewer";
        emit({
          type: "tool.denied",
          runId,
          turn: state.turn,
          callId: pending.callId,
          toolName: pending.toolName,
          reason,
        });
        state.messages.push({
          role: "tool",
          callId: pending.callId,
          toolName: pending.toolName,
          content: { error: "Approval denied", reason },
          isError: true,
        });
        await setStatus("BuildingContext");
      } else {
        await setStatus("ExecutingActions");
        const lastAssistant = [...state.messages]
          .reverse()
          .find((m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0);
        const batch: readonly ToolCallRequest[] =
          lastAssistant?.role === "assistant" && lastAssistant.toolCalls
            ? lastAssistant.toolCalls
            : [{ callId: pending.callId, name: pending.toolName, arguments: pending.arguments }];

        const suspended = await runActionBatch(batch, pending.actionIndex, true);
        if (suspended) return suspended;
      }
    } else {
      await setStatus("Preparing");
      state.messages = buildInitialMessages(input);
      assertNotAborted(signal);
      await setStatus("BuildingContext");
    }

    // Main bounded agent loop
    while (!isTerminalStatus(state.status)) {
      assertNotAborted(signal);

      const nextTurn = state.turn + 1;
      checkPreTurnBudgets(state.counters, agent.limits, nextTurn);

      state.turn = nextTurn;
      emit({ type: "turn.started", runId, turn: state.turn });

      const authorizedTools = filterAuthorizedTools(agent.tools ?? [], identity);
      const assembled = assembleContext({
        instructions: agent.instructions,
        messages: state.messages,
        authorizedTools,
        limits: agent.limits,
      });

      await setStatus("CallingModel");
      assertNotAborted(signal);

      const modelOpId = buildModelOpId(runId, state.turn);
      const response = await executionAdapter.executeStep<ModelResponse>(
        {
          opId: modelOpId,
          runId,
          turn: state.turn,
          kind: "model",
          stateSnapshot: structuredClone(state),
        },
        () =>
          model.generate(
            {
              model: agent.model.model,
              systemInstructions: assembled.systemInstructions,
              messages: assembled.messages,
              tools: assembled.tools,
              temperature: agent.model.temperature,
              maxOutputTokens: agent.model.maxOutputTokens,
            },
            {
              signal,
              onDelta: (delta) => {
                if (!signal?.aborted) {
                  emit({
                    type: "text.delta",
                    runId,
                    turn: state.turn,
                    delta: delta.delta,
                  });
                }
              },
            },
          ),
      );

      assertNotAborted(signal);

      state.counters.turns += 1;
      state.counters.inputTokens += response.usage.inputTokens;
      state.counters.outputTokens += response.usage.outputTokens;
      state.counters.totalTokens += response.usage.totalTokens;
      state.counters.cachedInputTokens += response.usage.cachedInputTokens ?? 0;
      state.counters.costUsd += response.usage.costUsd ?? 0;

      emit({
        type: "turn.completed",
        runId,
        turn: state.turn,
        usage: response.usage,
      });

      checkAccumulatedBudgets(state.counters, agent.limits);

      const assistantMsg: Message = {
        role: "assistant",
        content: response.content,
        ...(response.toolCalls.length > 0
          ? { toolCalls: structuredClone([...response.toolCalls]) }
          : {}),
      };
      state.messages.push(assistantMsg);

      if (response.toolCalls.length === 0) {
        state.finalOutput = response.content;
        await setStatus("Completed");
        emit({
          type: "run.completed",
          runId,
          output: response.content,
          counters: structuredClone(state.counters),
        });
        return {
          status: "Completed",
          runId,
          output: response.content,
          counters: structuredClone(state.counters),
          state: structuredClone(state),
        };
      }

      await setStatus("ExecutingActions");
      const suspended = await runActionBatch(response.toolCalls, 0, false);
      if (suspended) return suspended;
    }

    return {
      status: "Failed",
      runId,
      error: { code: "UNEXPECTED_TERMINATION", message: "Loop exited unexpectedly", retryable: false },
      counters: structuredClone(state.counters),
      state: structuredClone(state),
    };
  } catch (err) {
    if (err instanceof ReplayCrashError) {
      throw err;
    }
    if (err instanceof RunCancelledError || signal?.aborted) {
      return settleCancelled(toErrorMessage(err));
    }
    return settleFailed(err);
  }
}
