import {
  ApprovalSuspensionSignal,
  BudgetExceededError,
  PolicyViolationError,
  ReplayCrashError,
  RunCancelledError,
  TerminalRunError,
  ValidationError,
  type ApprovalDecision,
  type JsonValue,
  type PendingApproval,
  type RunOutcome,
  type ToolCallRequest,
  type ToolDefinition,
} from "../contracts/index.js";
import {
  assertNotAborted,
  authorizeTool,
  checkToolCallBudget,
  shouldRequireApproval,
  validateJsonSchema,
} from "../policy/index.js";
import { buildApprovalOpId, buildToolOpId } from "./op-id.js";
import {
  SteerInterruptSignal,
  createStepSignal,
  flushPendingSteers,
  recordApprovalDenial,
  recordToolResult,
  setRunStatus,
  startTelemetrySpan,
  toErrorMessage,
  type RunSession,
} from "./run-context.js";

function isFatalToolError(err: unknown): boolean {
  return (
    err instanceof RunCancelledError ||
    err instanceof TerminalRunError ||
    err instanceof PolicyViolationError ||
    err instanceof BudgetExceededError ||
    err instanceof ReplayCrashError
  );
}

type PreflightEntry =
  | { kind: "immediate_error"; toolCall: ToolCallRequest; actionIndex: number; content: JsonValue }
  | {
      kind: "ready";
      toolCall: ToolCallRequest;
      actionIndex: number;
      tool: ToolDefinition;
      requiresApproval: boolean;
    };

function preflightAction(
  session: RunSession,
  toolCall: ToolCallRequest,
  actionIndex: number,
  alreadyApproved: boolean,
): PreflightEntry {
  const { runId, state, agent, identity, toolMap } = session;

  if (!alreadyApproved) {
    session.emit({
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
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      content: { error: `Unknown tool "${toolCall.name}"` },
    };
  }

  const auth = authorizeTool(tool, identity);
  if (!auth.authorized) {
    const reason = auth.reason ?? "Tool not authorized";
    session.emit({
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
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      content: { error: "Unauthorized", reason },
    };
  }

  const validation = validateJsonSchema(toolCall.arguments, tool.inputSchema);
  if (!validation.valid) {
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      content: {
        error: "Invalid tool arguments",
        issues: validation.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      },
    };
  }

  return {
    kind: "ready",
    toolCall,
    actionIndex,
    tool,
    requiresApproval: !alreadyApproved && shouldRequireApproval(tool, toolCall.arguments, identity),
  };
}

async function awaitToolApproval(
  session: RunSession,
  toolCall: ToolCallRequest,
  actionIndex: number,
): Promise<{ decision?: ApprovalDecision; suspended?: RunOutcome; steered?: boolean }> {
  const { runId, state, identity, executionAdapter } = session;
  const approvalOpId = buildApprovalOpId(runId, state.turn, actionIndex, toolCall.callId);
  const pending: PendingApproval = {
    opId: approvalOpId,
    callId: toolCall.callId,
    toolName: toolCall.name,
    arguments: structuredClone(toolCall.arguments),
    actionIndex,
    turn: state.turn,
  };
  state.pendingApproval = pending;
  await setRunStatus(session, "Waiting");

  const { signal: stepSignal, cleanup } = createStepSignal(session);
  try {
    const steerRace = new Promise<never>((_, reject) => {
      if (stepSignal.aborted && stepSignal.reason instanceof SteerInterruptSignal) {
        reject(stepSignal.reason);
        return;
      }
      stepSignal.addEventListener(
        "abort",
        () => {
          if (stepSignal.reason instanceof SteerInterruptSignal) reject(stepSignal.reason);
        },
        { once: true },
      );
    });

    const decision = await Promise.race([
      executionAdapter.awaitApproval(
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
      ),
      steerRace,
    ]);

    assertNotAborted(session.signal);
    state.pendingApproval = undefined;
    return { decision };
  } catch (err) {
    if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
      state.pendingApproval = undefined;
      return { steered: true };
    }
    if (err instanceof ApprovalSuspensionSignal) {
      session.emit({ type: "run.waiting", runId, pendingApproval: structuredClone(pending) });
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
  } finally {
    cleanup();
  }
}

async function invokeToolStep(
  session: RunSession,
  entry: Extract<PreflightEntry, { kind: "ready" }>,
  stepSignal: AbortSignal,
): Promise<{ actionIndex: number; toolCall: ToolCallRequest; result: JsonValue; isError: boolean }> {
  const { runId, state, identity, executionAdapter } = session;
  const toolOpId = buildToolOpId(runId, state.turn, entry.actionIndex, entry.toolCall.callId);
  const span = startTelemetrySpan(session, "tool.execute", {
    runId,
    turn: state.turn,
    toolName: entry.toolCall.name,
    opId: toolOpId,
  });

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
        entry.tool.execute(structuredClone(entry.toolCall.arguments), {
          runId,
          turn: state.turn,
          callId: entry.toolCall.callId,
          identity,
          signal: stepSignal,
          delegate: session.delegate,
        }),
    );
  } catch (err) {
    if (isFatalToolError(err) || err instanceof SteerInterruptSignal) {
      throw err;
    }
    if (stepSignal.aborted) {
      if (session.signal.aborted) assertNotAborted(session.signal);
      throw new SteerInterruptSignal();
    }
    isError = true;
    result = { error: toErrorMessage(err) };
  } finally {
    span.end({ toolName: entry.toolCall.name, isError });
  }

  return { actionIndex: entry.actionIndex, toolCall: entry.toolCall, result, isError };
}

async function runReadySegment(
  session: RunSession,
  segment: Extract<PreflightEntry, { kind: "ready" }>[],
  allToolCalls: readonly ToolCallRequest[],
): Promise<{ interruptedBySteer: boolean }> {
  if (segment.length === 0) return { interruptedBySteer: false };

  const concurrency = Math.max(1, Math.floor(session.agent.limits?.maxConcurrentTools ?? 1));

  // Sequential fast path keeps single-tool and maxConcurrentTools=1 behavior deterministic
  if (concurrency === 1) {
    for (const item of segment) {
      assertNotAborted(session.signal);
      if (session.pendingSteers.length > 0) {
        await flushPendingSteers(session, allToolCalls);
        return { interruptedBySteer: true };
      }
      checkToolCallBudget(session.state.counters, session.agent.limits);
      const { signal: stepSignal, cleanup } = createStepSignal(session);
      try {
        const outcome = await invokeToolStep(session, item, stepSignal);
        assertNotAborted(session.signal);
        session.state.counters.toolCalls += 1;
        recordToolResult(session, outcome.toolCall.callId, outcome.toolCall.name, outcome.result, outcome.isError);
      } catch (err) {
        if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
          await flushPendingSteers(session, allToolCalls);
          return { interruptedBySteer: true };
        }
        throw err;
      } finally {
        cleanup();
      }
    }
    return { interruptedBySteer: false };
  }

  // Reserve budget slots upfront for the batch so parallel workers never exceed maxToolCalls
  const maxTools = session.agent.limits?.maxToolCalls;
  if (maxTools !== undefined && session.state.counters.toolCalls + segment.length > maxTools) {
    checkToolCallBudget(
      { ...session.state.counters, toolCalls: maxTools },
      session.agent.limits,
    );
  }

  const results: Array<Awaited<ReturnType<typeof invokeToolStep>> | undefined> = new Array(segment.length);
  const { signal: stepSignal, cleanup } = createStepSignal(session);
  let nextSlot = 0;
  let fatalErr: unknown;
  let steered = false;

  const worker = async () => {
    while (true) {
      if (fatalErr !== undefined || steered || stepSignal.aborted) return;
      const slot = nextSlot;
      nextSlot += 1;
      if (slot >= segment.length) return;
      try {
        results[slot] = await invokeToolStep(session, segment[slot]!, stepSignal);
      } catch (err) {
        if (err instanceof SteerInterruptSignal) {
          steered = true;
        } else {
          fatalErr = err;
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.min(concurrency, segment.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    cleanup();
  }

  if (fatalErr !== undefined) throw fatalErr;
  assertNotAborted(session.signal);

  // Commit completed results strictly in ascending actionIndex order
  for (const res of results) {
    if (!res) continue;
    session.state.counters.toolCalls += 1;
    recordToolResult(session, res.toolCall.callId, res.toolCall.name, res.result, res.isError);
  }

  if (steered || session.pendingSteers.length > 0) {
    await flushPendingSteers(session, allToolCalls);
    return { interruptedBySteer: true };
  }
  return { interruptedBySteer: false };
}

export async function runActionBatch(
  session: RunSession,
  toolCalls: readonly ToolCallRequest[],
  startIndex: number,
  firstAlreadyApproved: boolean,
): Promise<RunOutcome | undefined> {
  const slice = toolCalls.slice(startIndex);
  const readySegment: Extract<PreflightEntry, { kind: "ready" }>[] = [];

  for (let offset = 0; offset < slice.length; offset += 1) {
    assertNotAborted(session.signal);
    if (session.pendingSteers.length > 0) {
      await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (session.pendingSteers.length > 0) {
        await flushPendingSteers(session, toolCalls);
      }
      return undefined;
    }

    const actionIndex = startIndex + offset;
    const entry = preflightAction(
      session,
      slice[offset]!,
      actionIndex,
      firstAlreadyApproved && offset === 0,
    );

    if (entry.kind === "immediate_error") {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;
      recordToolResult(session, entry.toolCall.callId, entry.toolCall.name, entry.content, true);
      continue;
    }

    if (entry.requiresApproval) {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;

      checkToolCallBudget(session.state.counters, session.agent.limits);
      const approval = await awaitToolApproval(session, entry.toolCall, entry.actionIndex);
      if (approval.steered) {
        await flushPendingSteers(session, toolCalls);
        return undefined;
      }
      if (approval.suspended) {
        return approval.suspended;
      }
      const decision = approval.decision!;
      if (!decision.approved) {
        const reason = decision.reason ?? "Tool execution denied by reviewer";
        recordApprovalDenial(session, entry.toolCall.callId, entry.toolCall.name, reason);
        await setRunStatus(session, "BuildingContext");
        return undefined;
      }
      await setRunStatus(session, "ExecutingActions");
      const singleRes = await runReadySegment(session, [entry], toolCalls);
      if (singleRes.interruptedBySteer) return undefined;
      continue;
    }

    readySegment.push(entry);
  }

  const finalSeg = await runReadySegment(session, readySegment, toolCalls);
  if (finalSeg.interruptedBySteer) return undefined;

  if (session.state.status === "ExecutingActions") {
    await setRunStatus(session, "BuildingContext");
  }
  return undefined;
}

export async function resumePendingApproval(
  session: RunSession,
  approvalDecision?: ApprovalDecision,
): Promise<RunOutcome | undefined> {
  const { runId, state, identity, executionAdapter } = session;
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

  assertNotAborted(session.signal);
  state.pendingApproval = undefined;

  if (!decision.approved) {
    const reason = decision.reason ?? "Tool execution denied by reviewer";
    recordApprovalDenial(session, pending.callId, pending.toolName, reason);
    await setRunStatus(session, "BuildingContext");
    return undefined;
  }

  await setRunStatus(session, "ExecutingActions");
  const lastAssistant = [...state.messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0);
  const batch: readonly ToolCallRequest[] =
    lastAssistant?.role === "assistant" && lastAssistant.toolCalls
      ? lastAssistant.toolCalls
      : [{ callId: pending.callId, name: pending.toolName, arguments: pending.arguments }];

  return runActionBatch(session, batch, pending.actionIndex, true);
}
