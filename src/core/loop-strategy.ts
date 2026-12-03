import { assembleContext } from "../context/index.js";
import {
  isTerminalStatus,
  type Message,
  type ModelResponse,
  type RunOutcome,
} from "../contracts/index.js";
import {
  assertNotAborted,
  checkAccumulatedBudgets,
  checkPreTurnBudgets,
  filterAuthorizedTools,
} from "../policy/index.js";
import { runActionBatch } from "./action-executor.js";
import { buildModelOpId } from "./op-id.js";
import {
  recordModelUsage,
  setRunStatus,
  settleCompleted,
  type RunSession,
} from "./run-context.js";

export async function runToolCallingLoop(session: RunSession): Promise<RunOutcome> {
  const { runId, state, agent, identity, model, executionAdapter, signal } = session;

  while (!isTerminalStatus(state.status)) {
    assertNotAborted(signal);

    const nextTurn = state.turn + 1;
    checkPreTurnBudgets(state.counters, agent.limits, nextTurn);

    state.turn = nextTurn;
    session.emit({ type: "turn.started", runId, turn: state.turn });

    const authorizedTools = filterAuthorizedTools(agent.tools ?? [], identity);
    const assembled = assembleContext({
      instructions: agent.instructions,
      messages: state.messages,
      authorizedTools,
      limits: agent.limits,
    });

    await setRunStatus(session, "CallingModel");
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
                session.emit({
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

    recordModelUsage(session, response.usage);
    session.emit({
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
      return settleCompleted(session, response.content);
    }

    await setRunStatus(session, "ExecutingActions");
    const suspended = await runActionBatch(session, response.toolCalls, 0, false);
    if (suspended) {
      return suspended;
    }
  }

  return {
    status: "Failed",
    runId,
    error: { code: "UNEXPECTED_TERMINATION", message: "Loop exited unexpectedly", retryable: false },
    counters: structuredClone(state.counters),
    state: structuredClone(state),
  };
}
