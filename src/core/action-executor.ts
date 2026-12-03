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
  recordApprovalDenial,
  recordToolResult,
  setRunStatus,
  toErrorMessage,
  type RunSession,
} from "./run-context.js";

interface ActionResult {
  suspended?: RunOutcome;
  deniedBreak?: boolean;
}

function isFatalToolError(err: unknown): boolean {
  return (
    err instanceof RunCancelledError ||
    err instanceof TerminalRunError ||
    err instanceof PolicyViolationError ||
    err instanceof BudgetExceededError ||
    err instanceof ReplayCrashError
  );
}

async function awaitToolApproval(
  session: RunSession,
  toolCall: ToolCallRequest,
  actionIndex: number,
): Promise<{ decision?: ApprovalDecision; suspended?: RunOutcome }> {
  const { runId, state, agent, identity, executionAdapter, signal } = session;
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

  try {
    const decision = await executionAdapter.awaitApproval(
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
    assertNotAborted(signal);
    state.pendingApproval = undefined;
    return { decision };
  } catch (err) {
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
  }
}

export async function executeAction(
  session: RunSession,
  toolCall: ToolCallRequest,
  actionIndex: number,
  alreadyApproved = false,
): Promise<ActionResult> {
  const { runId, state, agent, identity, executionAdapter, toolMap, signal } = session;
  assertNotAborted(signal);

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
    recordToolResult(session, toolCall.callId, toolCall.name, { error: `Unknown tool "${toolCall.name}"` }, true);
    return {};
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
    recordToolResult(session, toolCall.callId, toolCall.name, { error: "Unauthorized", reason }, true);
    return {};
  }

  const validation = validateJsonSchema(toolCall.arguments, tool.inputSchema);
  if (!validation.valid) {
    const result: JsonValue = {
      error: "Invalid tool arguments",
      issues: validation.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    };
    recordToolResult(session, toolCall.callId, toolCall.name, result, true);
    return {};
  }

  checkToolCallBudget(state.counters, agent.limits);

  if (!alreadyApproved && shouldRequireApproval(tool, toolCall.arguments, identity)) {
    const approval = await awaitToolApproval(session, toolCall, actionIndex);
    if (approval.suspended) {
      return { suspended: approval.suspended };
    }
    const decision = approval.decision!;
    if (!decision.approved) {
      const reason = decision.reason ?? "Tool execution denied by reviewer";
      recordApprovalDenial(session, toolCall.callId, toolCall.name, reason);
      await setRunStatus(session, "BuildingContext");
      return { deniedBreak: true };
    }
    await setRunStatus(session, "ExecutingActions");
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
    if (isFatalToolError(err)) {
      throw err;
    }
    isError = true;
    result = { error: toErrorMessage(err) };
  }

  assertNotAborted(signal);
  state.counters.toolCalls += 1;
  recordToolResult(session, toolCall.callId, toolCall.name, result, isError);
  return {};
}

export async function runActionBatch(
  session: RunSession,
  toolCalls: readonly ToolCallRequest[],
  startIndex: number,
  firstAlreadyApproved: boolean,
): Promise<RunOutcome | undefined> {
  for (let i = startIndex; i < toolCalls.length; i += 1) {
    const res = await executeAction(
      session,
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
  if (session.state.status === "ExecutingActions") {
    await setRunStatus(session, "BuildingContext");
  }
  return undefined;
}

export async function resumePendingApproval(
  session: RunSession,
  approvalDecision?: ApprovalDecision,
): Promise<RunOutcome | undefined> {
  const { runId, state, identity, executionAdapter, signal } = session;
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
