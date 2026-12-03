import { buildContextWithCompaction } from "../context/index.js";
import {
  isTerminalStatus,
  type ExecutionStrategy,
  type Message,
  type ModelResponse,
  type RunOutcome,
  type StrategyExecutionContext,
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
  SteerInterruptSignal,
  createStepSignal,
  flushPendingSteers,
  recordModelUsage,
  setRunStatus,
  settleCompleted,
  startTelemetrySpan,
  type RunSession,
} from "./run-context.js";

export async function runLoopIteration(session: RunSession): Promise<RunOutcome | undefined> {
  const { runId, state, agent, identity, model, executionAdapter } = session;
  assertNotAborted(session.signal);

  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session);
  }

  const nextTurn = state.turn + 1;
  checkPreTurnBudgets(state.counters, agent.limits, nextTurn);

  state.turn = nextTurn;
  session.emit({ type: "turn.started", runId, turn: state.turn });

  const ctxSpan = startTelemetrySpan(session, "context.build", { runId, turn: state.turn });
  const authorizedTools = filterAuthorizedTools(agent.tools ?? [], identity);
  const assembled = await buildContextWithCompaction({
    runId,
    identity,
    instructions: agent.instructions,
    messages: state.messages,
    authorizedTools,
    limits: agent.limits,
    compaction: agent.compaction,
    memory: session.memory,
    knowledge: session.knowledge,
  });
  ctxSpan.end({
    estimatedInputTokens: assembled.estimatedInputTokens,
    compacted: assembled.compactionStats.compacted,
  });

  if (assembled.compactionStats.compacted) {
    session.emit({
      type: "context.compacted",
      runId,
      turn: state.turn,
      droppedTurns: assembled.compactionStats.droppedTurns,
      prunedToolOutputs: assembled.compactionStats.prunedToolOutputs,
      tokensBefore: assembled.compactionStats.tokensBefore,
      tokensAfter: assembled.compactionStats.tokensAfter,
    });
  }

  await setRunStatus(session, "CallingModel");
  assertNotAborted(session.signal);

  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session);
    return undefined;
  }

  const modelOpId = buildModelOpId(runId, state.turn);
  const modelSpan = startTelemetrySpan(session, "model.generate", {
    runId,
    turn: state.turn,
    model: agent.model.model,
    opId: modelOpId,
  });
  const { signal: stepSignal, cleanup } = createStepSignal(session);
  const scrubber = session.redactor.createDeltaScrubber((cleanDelta) => {
    if (!session.signal.aborted && !(stepSignal.reason instanceof SteerInterruptSignal)) {
      session.emit({
        type: "text.delta",
        runId,
        turn: state.turn,
        delta: cleanDelta,
      });
    }
  });

  let response: ModelResponse;
  try {
    const steerRace = new Promise<never>((_, reject) => {
      if (stepSignal.aborted && stepSignal.reason instanceof SteerInterruptSignal) {
        reject(stepSignal.reason);
        return;
      }
      stepSignal.addEventListener(
        "abort",
        () => {
          if (stepSignal.reason instanceof SteerInterruptSignal) {
            reject(stepSignal.reason);
          }
        },
        { once: true },
      );
    });

    response = await Promise.race([
      executionAdapter.executeStep<ModelResponse>(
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
              ...(agent.model.provider !== undefined ? { provider: agent.model.provider } : {}),
              model: agent.model.model,
              systemInstructions: assembled.systemInstructions,
              messages: assembled.messages,
              tools: assembled.tools,
              temperature: agent.model.temperature,
              maxOutputTokens: agent.model.maxOutputTokens,
            },
            {
              signal: stepSignal,
              onDelta: (delta) => {
                scrubber.push(delta.delta);
              },
            },
          ),
      ),
      steerRace,
    ]);
    scrubber.flush();
    modelSpan.end({ finishReason: response.finishReason, totalTokens: response.usage.totalTokens });
  } catch (err) {
    if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
      modelSpan.end({ steered: true });
      await flushPendingSteers(session);
      return undefined;
    }
    modelSpan.end({ error: true });
    throw err;
  } finally {
    cleanup();
  }

  assertNotAborted(session.signal);

  recordModelUsage(session, response.usage);
  session.emit({
    type: "turn.completed",
    runId,
    turn: state.turn,
    usage: response.usage,
  });

  checkAccumulatedBudgets(state.counters, agent.limits);

  const cleanContent = session.redactor.redactString(response.content);
  const assistantMsg: Message = {
    role: "assistant",
    content: cleanContent,
    ...(response.toolCalls.length > 0
      ? { toolCalls: structuredClone([...response.toolCalls]) }
      : {}),
  };
  state.messages.push(assistantMsg);

  // Urgent steering takes precedence over finishing or executing queued tools
  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session, response.toolCalls);
    return undefined;
  }

  if (response.toolCalls.length === 0) {
    const nextFollowUp = session.pendingFollowUps.shift();
    if (nextFollowUp !== undefined) {
      state.messages.push({
        role: "user",
        content: session.redactor.redactString(nextFollowUp),
      });
      await setRunStatus(session, "BuildingContext");
      return undefined;
    }
    return settleCompleted(session, cleanContent);
  }

  await setRunStatus(session, "ExecutingActions");
  const suspended = await runActionBatch(session, response.toolCalls, 0, false);
  if (suspended) {
    return suspended;
  }
  return undefined;
}

export class DefaultToolLoopStrategy implements ExecutionStrategy {
  readonly id = "tool-calling-loop";

  async execute(ctx: StrategyExecutionContext): Promise<RunOutcome> {
    while (!isTerminalStatus(ctx.state.status)) {
      const outcome = await ctx.runNextLoopIteration();
      if (outcome) {
        return outcome;
      }
    }

    return {
      status: "Failed",
      runId: ctx.runId,
      error: { code: "UNEXPECTED_TERMINATION", message: "Loop exited unexpectedly", retryable: false },
      counters: structuredClone(ctx.state.counters),
      state: structuredClone(ctx.state),
    };
  }
}

export async function runToolCallingLoop(
  session: RunSession,
  strategy: ExecutionStrategy = new DefaultToolLoopStrategy(),
): Promise<RunOutcome> {
  return strategy.execute({
    runId: session.runId,
    agent: session.agent,
    identity: session.identity,
    state: session.state,
    signal: session.signal,
    runNextLoopIteration: () => runLoopIteration(session),
  });
}
