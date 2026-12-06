import {
  ApprovalSuspensionSignal,
  BudgetExceededError,
  HandoffSignal,
  PolicyViolationError,
  ReplayCrashError,
  RunCancelledError,
  TerminalRunError,
  ToolExecutionError,
  ValidationError,
  type ApprovalDecision,
  type ApprovalEvaluation,
  type JsonValue,
  type PendingApproval,
  type RunOutcome,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "../contracts/index.js";
import {
  approvalFingerprint,
  approvalIdempotencyKey,
  approvalScopeKey,
  approvalScopesFor,
  assertNotAborted,
  authorizeTool,
  evaluateApproval,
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

function toolCallKey(call: ToolCallRequest): string {
  return `${call.name}:${JSON.stringify(call.arguments)}`;
}

function isFatalToolError(err: unknown): boolean {
  return (
    err instanceof RunCancelledError ||
    err instanceof TerminalRunError ||
    err instanceof PolicyViolationError ||
    err instanceof BudgetExceededError ||
    err instanceof HandoffSignal ||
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
      evaluation: ApprovalEvaluation;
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
    const inCatalog = session.agent.toolCatalog?.some((candidate) => candidate.name === toolCall.name);
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      content: inCatalog
        ? {
            error:
              `Tool "${toolCall.name}" exists but is not loaded. ` +
              `Call search_tools with query "${toolCall.name}" to load it, then call it again.`,
          }
        : {
            error:
              `Unknown tool "${toolCall.name}". ` +
              "Use search_tools to find the right tool before calling it.",
          },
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

  const evaluation = evaluateApproval({
    tool,
    args: toolCall.arguments,
    identity,
    ...(agent.approvalPolicy ? { policy: agent.approvalPolicy } : {}),
  });
  if (evaluation.action === "deny") {
    session.emit({
      type: "tool.denied",
      runId,
      turn: state.turn,
      callId: toolCall.callId,
      toolName: toolCall.name,
      reason: evaluation.reason,
    });
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      content: {
        error: "Tool denied by approval policy",
        reason: evaluation.reason,
        risk: evaluation.risk,
        ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
      },
    };
  }

  return {
    kind: "ready",
    toolCall,
    actionIndex,
    tool,
    requiresApproval: !alreadyApproved && evaluation.action === "ask",
    evaluation,
  };
}

async function findStickyDecision(
  session: RunSession,
  request: ToolApprovalRequest,
): Promise<ToolApprovalDecision | undefined> {
  for (const scope of request.scopes) {
    const cached = session.approvalDecisions.get(approvalScopeKey(request, scope));
    if (cached) return cached;
  }
  return session.approvalStore?.findStickyDecision(request);
}

async function rememberDecision(
  session: RunSession,
  request: ToolApprovalRequest,
  decision: ApprovalDecision,
): Promise<ToolApprovalDecision> {
  const scope = decision.scope ?? "once";
  const record: ToolApprovalDecision = {
    requestId: request.id,
    approved: decision.approved,
    scope,
    decidedAtMs: decision.decidedAtMs ?? Date.now(),
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
    ...(decision.editedArguments ? { editedArguments: decision.editedArguments } : {}),
    ...(decision.autoReviewed ? { autoReviewed: true } : {}),
    ...(request.matchedRuleId ? { matchedRuleId: request.matchedRuleId } : {}),
  };
  session.approvalDecisions.set(approvalScopeKey(request, scope), record);
  session.state.approvalDecisions = Object.fromEntries(session.approvalDecisions);
  session.emit({
    type: "approval.decided",
    runId: request.runId,
    turn: request.turn,
    requestId: request.id,
    approved: record.approved,
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.autoReviewed ? { autoReviewed: true } : {}),
    ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
  });
  if (session.approvalStore) {
    await session.approvalStore.recordDecision(request, record);
  }
  return record;
}

function adapterDecision(record: ToolApprovalDecision): ApprovalDecision {
  return {
    approved: record.approved,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
    requestId: record.requestId,
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.editedArguments ? { editedArguments: record.editedArguments } : {}),
    ...(record.autoReviewed ? { autoReviewed: true } : {}),
    ...(record.matchedRuleId ? { matchedRuleId: record.matchedRuleId } : {}),
    ...(record.decidedAtMs !== undefined ? { decidedAtMs: record.decidedAtMs } : {}),
  };
}

async function awaitToolApproval(
  session: RunSession,
  entry: Extract<PreflightEntry, { kind: "ready" }>,
): Promise<{ decision?: ApprovalDecision; suspended?: RunOutcome; steered?: boolean }> {
  const { toolCall, tool, actionIndex, evaluation } = entry;
  const { runId, state, identity, executionAdapter } = session;
  const approvalOpId = buildApprovalOpId(runId, state.turn, actionIndex, toolCall.callId);
  const fingerprint = await approvalFingerprint(tool, toolCall.arguments);
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + 24 * 60 * 60 * 1000;
  const request: ToolApprovalRequest = {
    id: approvalOpId,
    runId,
    agentId: session.agent.id,
    ...(state.threadId ? { conversationId: state.threadId } : {}),
    callId: toolCall.callId,
    toolName: toolCall.name,
    ...(tool.displayName ? { displayName: tool.displayName } : {}),
    source: tool.source ?? "custom",
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.target ? { target: tool.target } : {}),
    risk: evaluation.risk,
    arguments: structuredClone(toolCall.arguments),
    fingerprint,
    reason: evaluation.reason,
    ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
    policyMode: session.agent.approvalPolicy?.mode ?? "custom",
    scopes: approvalScopesFor(tool),
    turn: state.turn,
    actionIndex,
    createdAtMs,
    expiresAtMs,
    approvalsRequired: session.agent.approvalPolicy?.escalation?.requireSecondApprover ? 2 : 1,
    ...(session.agent.approvalPolicy?.escalation
      ? { escalation: session.agent.approvalPolicy.escalation }
      : {}),
  };

  const sticky = await findStickyDecision(session, request);
  if (sticky) {
    return { decision: adapterDecision(sticky) };
  }

  if (evaluation.autoReview && session.approvalReviewer) {
    try {
      const review = await session.approvalReviewer.review(request);
      if (review.action === "allow") {
        const decision: ApprovalDecision = {
          approved: true,
          reason: review.reason,
          autoReviewed: true,
          requestId: request.id,
          decidedAtMs: Date.now(),
        };
        await rememberDecision(session, request, decision);
        return { decision };
      }
    } catch {
      // Auto-review failure falls back to asking the user.
    }
  }

  const pending: PendingApproval = {
    opId: approvalOpId,
    requestId: request.id,
    agentId: request.agentId,
    conversationId: request.conversationId,
    callId: request.callId,
    toolName: request.toolName,
    displayName: request.displayName,
    source: request.source,
    connectionId: request.connectionId,
    target: request.target,
    risk: request.risk,
    arguments: structuredClone(request.arguments),
    actionIndex,
    turn: state.turn,
    reason: request.reason,
    fingerprint: request.fingerprint,
    policyMode: request.policyMode,
    matchedRuleId: request.matchedRuleId,
    scopes: request.scopes,
    createdAtMs: request.createdAtMs,
    expiresAtMs,
    approvalsRequired: request.approvalsRequired,
    ...(request.escalation ? { escalation: request.escalation } : {}),
  };
  state.pendingApprovals = [pending];
  session.emit({
    type: "approval.requested",
    runId,
    turn: state.turn,
    request: structuredClone(pending),
  });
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
          reason: request.reason,
        },
      ),
      steerRace,
    ]);

    assertNotAborted(session.signal);
    state.pendingApprovals = undefined;
    await rememberDecision(session, request, decision);
    return { decision };
  } catch (err) {
    if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
      state.pendingApprovals = undefined;
      return { steered: true };
    }
    if (err instanceof ApprovalSuspensionSignal) {
      session.emit({ type: "run.waiting", runId, pendingApprovals: structuredClone([pending]) });
      return {
        suspended: {
          status: "Waiting",
          runId,
          pendingApprovals: structuredClone([pending]),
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
  const hookCtx = { runId, turn: state.turn, identity, state };

  try {
    if (session.agent.hooks?.beforeTool) {
      const decision = await session.agent.hooks.beforeTool(
        entry.toolCall,
        hookCtx,
      );
      if ("action" in decision && decision.action === "deny") {
        isError = true;
        result = { error: "Tool denied by hook", reason: decision.reason };
        span.end({ toolName: entry.toolCall.name, isError: true });
        return { actionIndex: entry.actionIndex, toolCall: entry.toolCall, result, isError };
      }
    }

    const timeoutMs = entry.tool.timeoutMs ?? 0;
    const timeoutController = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => timeoutController.abort(new Error("Tool timed out")), timeoutMs)
        : undefined;
    const toolSignal =
      timeoutMs > 0
        ? AbortSignal.any([stepSignal, timeoutController.signal])
        : stepSignal;

    const retry = entry.tool.retry;
    const maxAttempts = Math.max(1, retry?.maxAttempts ?? 1);
    const baseDelay = Math.max(0, retry?.baseDelayMs ?? 250);
    const maxDelay = Math.max(baseDelay, retry?.maxDelayMs ?? 4_000);

    const runTool = async (): Promise<JsonValue> => {
      const deterministicKey =
        entry.tool.idempotencyKey ??
        (await approvalIdempotencyKey({
          runId,
          callId: entry.toolCall.callId,
          tool: entry.tool,
          args: entry.toolCall.arguments,
        }));
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const execution = entry.tool.execute(structuredClone(entry.toolCall.arguments), {
            runId,
            ...(state.threadId !== undefined ? { threadId: state.threadId } : {}),
            turn: state.turn,
            callId: entry.toolCall.callId,
            identity,
            signal: toolSignal,
            idempotencyKey: deterministicKey,
            delegate: session.delegate,
            ...(session.deps !== undefined ? { deps: session.deps } : {}),
            ...(session.agent.metadata !== undefined ? { metadata: session.agent.metadata } : {}),
            onEvent: (event) => session.emit(event),
            requestHandoff: async (request) => {
              throw new HandoffSignal(request);
            },
            ...(session.askParent ? { askParent: session.askParent } : {}),
            registerTools: (tools) => session.registerTools(tools),
          });
          if (timeoutMs > 0) {
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
            const timeoutPromise = new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error(`Tool timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
            });
            try {
              return await Promise.race([execution, timeoutPromise]);
            } finally {
              if (timeoutHandle) clearTimeout(timeoutHandle);
            }
          }
          return await execution;
        } catch (err) {
          lastError = err;
          const timedOut =
            timeoutMs > 0 && err instanceof Error && /timed out after/.test(err.message);
          if (timedOut) {
            session.emit({
              type: "tool.timed_out",
              runId,
              turn: state.turn,
              callId: entry.toolCall.callId,
              toolName: entry.toolCall.name,
              timeoutMs,
            });
          }
          if (isFatalToolError(err) || err instanceof SteerInterruptSignal) throw err;
          if (attempt >= maxAttempts) throw err;
          const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
          session.emit({
            type: "tool.retried",
            runId,
            turn: state.turn,
            callId: entry.toolCall.callId,
            toolName: entry.toolCall.name,
            attempt,
            delayMs: delay,
            reason: toErrorMessage(err),
          });
          if (delay > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    };

    result = await executionAdapter.executeStep<JsonValue>(
      {
        opId: toolOpId,
        runId,
        turn: state.turn,
        kind: "tool",
        stateSnapshot: structuredClone(state),
      },
      runTool,
    );

    if (entry.tool.outputSchema) {
      const validation = validateJsonSchema(result, entry.tool.outputSchema);
      if (!validation.valid) {
        isError = true;
        result = {
          error: "Invalid tool output",
          issues: validation.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
          })),
        };
      }
    }

    if (!isError && session.agent.hooks?.afterTool) {
      result = await session.agent.hooks.afterTool(entry.toolCall, result, hookCtx);
    }

    if (timer) clearTimeout(timer);
    if (timeoutController.signal.aborted && !stepSignal.aborted) {
      session.emit({
        type: "tool.timed_out",
        runId,
        turn: state.turn,
        callId: entry.toolCall.callId,
        toolName: entry.toolCall.name,
        timeoutMs,
      });
      isError = true;
      result = { error: `Tool timed out after ${timeoutMs}ms` };
    }
  } catch (err) {
    if (isFatalToolError(err) || err instanceof SteerInterruptSignal) {
      throw err;
    }
    if (stepSignal.aborted) {
      if (session.signal.aborted) assertNotAborted(session.signal);
      throw new SteerInterruptSignal();
    }
    isError = true;
    result =
      err instanceof ToolExecutionError && err.details
        ? { error: err.message, ...err.details }
        : { error: toErrorMessage(err) };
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
  const anyUnsafe = segment.some((item) => item.tool.parallelSafe === false);

  // Sequential path handles concurrency=1 and any tool not marked parallelSafe.
  if (concurrency === 1 || anyUnsafe) {
    for (const item of segment) {
      assertNotAborted(session.signal);
      if (session.pendingSteers.length > 0) {
        await flushPendingSteers(session, allToolCalls);
        return { interruptedBySteer: true };
      }
      const maxToolCalls = session.agent.limits?.maxToolCalls;
      if (maxToolCalls !== undefined && session.state.counters.toolCalls >= maxToolCalls) {
        session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
        session.emit({
          type: "run.limit_approaching",
          runId: session.runId,
          turn: session.state.turn,
          reason: "tool_calls",
          remaining: 0,
        });
        await recordToolResult(
          session,
          item.toolCall.callId,
          item.toolCall.name,
          { skipped: true, reason: "maxToolCalls reached" },
          true,
        );
        continue;
      }
      const { signal: stepSignal, cleanup } = createStepSignal(session);
      try {
        const outcome = await invokeToolStep(session, item, stepSignal);
        assertNotAborted(session.signal);
        session.state.counters.toolCalls += 1;
        session.toolCallCache.set(toolCallKey(outcome.toolCall), outcome.result);
        await recordToolResult(session, outcome.toolCall.callId, outcome.toolCall.name, outcome.result, outcome.isError);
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

  // Reserve budget slots upfront for the batch so parallel workers never exceed maxToolCalls.
  const maxTools = session.agent.limits?.maxToolCalls;
  let runnable = segment;
  if (maxTools !== undefined && session.state.counters.toolCalls + segment.length > maxTools) {
    const remaining = Math.max(0, maxTools - session.state.counters.toolCalls);
    runnable = segment.slice(0, remaining);
    session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
    for (const skipped of segment.slice(remaining)) {
      await recordToolResult(
        session,
        skipped.toolCall.callId,
        skipped.toolCall.name,
        { skipped: true, reason: "maxToolCalls reached" },
        true,
      );
    }
  }

  const results: Array<Awaited<ReturnType<typeof invokeToolStep>> | undefined> = new Array(runnable.length);
  const { signal: stepSignal, cleanup } = createStepSignal(session);
  let nextSlot = 0;
  let fatalErr: unknown;
  let steered = false;

  const worker = async () => {
    while (true) {
      if (fatalErr !== undefined || steered || stepSignal.aborted) return;
      const slot = nextSlot;
      nextSlot += 1;
      if (slot >= runnable.length) return;
      try {
        results[slot] = await invokeToolStep(session, runnable[slot]!, stepSignal);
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
    const workerCount = Math.min(concurrency, runnable.length);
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
    session.toolCallCache.set(toolCallKey(res.toolCall), res.result);
    await recordToolResult(session, res.toolCall.callId, res.toolCall.name, res.result, res.isError);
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
    const toolCall = slice[offset]!;
    const cacheKey = toolCallKey(toolCall);
    if (session.toolCallCache.has(cacheKey)) {
      session.repeatedToolCalls += 1;
      session.emit({
        type: "tool.requested",
        runId: session.runId,
        turn: session.state.turn,
        callId: toolCall.callId,
        toolName: toolCall.name,
        arguments: toolCall.arguments,
      });
      await recordToolResult(
        session,
        toolCall.callId,
        toolCall.name,
        {
          repeated: true,
          note: "This exact call already ran in this run. Use the previous result instead of calling it again.",
          result: session.toolCallCache.get(cacheKey) ?? null,
        },
        false,
      );
      if (session.repeatedToolCalls >= 2 && session.wrapUpReason === undefined) {
        session.wrapUpReason = "tool_calls";
        session.emit({
          type: "run.wrapup_started",
          runId: session.runId,
          turn: session.state.turn,
          reason: "tool_calls",
        });
      }
      continue;
    }
    const entry = preflightAction(
      session,
      toolCall,
      actionIndex,
      firstAlreadyApproved && offset === 0,
    );

    if (entry.kind === "immediate_error") {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;
      session.toolCallCache.set(cacheKey, entry.content);
      await recordToolResult(session, entry.toolCall.callId, entry.toolCall.name, entry.content, true);
      continue;
    }

    if (entry.requiresApproval) {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;

      const maxToolCalls = session.agent.limits?.maxToolCalls;
      if (maxToolCalls !== undefined && session.state.counters.toolCalls >= maxToolCalls) {
        session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
        await recordToolResult(
          session,
          entry.toolCall.callId,
          entry.toolCall.name,
          { skipped: true, reason: "maxToolCalls reached" },
          true,
        );
        continue;
      }
      const approval = await awaitToolApproval(session, entry);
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
      if (session.state.status !== "ExecutingActions") {
        await setRunStatus(session, "ExecutingActions");
      }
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
  if (state.status !== "Waiting" || !state.pendingApprovals?.length) {
    throw new ValidationError(
      `Cannot resume run "${runId}" from status "${state.status}" without pendingApprovals`,
    );
  }

  const pending = state.pendingApprovals[0]!;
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
  state.pendingApprovals = undefined;

  const edited = decision.editedArguments;
  let effectiveArguments = pending.arguments;
  let fingerprint = pending.fingerprint ?? "";
  if (edited && decision.approved) {
    const pendingTool = session.toolMap.get(pending.toolName);
    if (!pendingTool) {
      recordApprovalDenial(session, pending.callId, pending.toolName, "Approved tool is no longer loaded");
      await setRunStatus(session, "BuildingContext");
      return undefined;
    }
    const validation = validateJsonSchema(edited, pendingTool.inputSchema);
    if (!validation.valid) {
      const reason =
        "Edited arguments failed schema validation: " +
        validation.issues.map((issue) => `${issue.path} ${issue.message}`).join("; ");
      recordApprovalDenial(session, pending.callId, pending.toolName, reason);
      await setRunStatus(session, "BuildingContext");
      return undefined;
    }
    effectiveArguments = structuredClone(edited);
    fingerprint = await approvalFingerprint(pendingTool, effectiveArguments);
  }

  const request: ToolApprovalRequest = {
    id: pending.requestId ?? pending.opId,
    runId,
    ...(pending.agentId ? { agentId: pending.agentId } : {}),
    ...(pending.conversationId ? { conversationId: pending.conversationId } : {}),
    callId: pending.callId,
    toolName: pending.toolName,
    ...(pending.displayName ? { displayName: pending.displayName } : {}),
    source: pending.source ?? "custom",
    ...(pending.connectionId ? { connectionId: pending.connectionId } : {}),
    ...(pending.target ? { target: pending.target } : {}),
    risk: pending.risk ?? "write",
    arguments: structuredClone(effectiveArguments),
    fingerprint,
    reason: pending.reason ?? "Tool requires approval.",
    ...(pending.matchedRuleId ? { matchedRuleId: pending.matchedRuleId } : {}),
    policyMode: pending.policyMode ?? "custom",
    scopes: pending.scopes ?? ["once"],
    turn: pending.turn,
    actionIndex: pending.actionIndex,
    createdAtMs: pending.createdAtMs ?? Date.now(),
    ...(pending.expiresAtMs ? { expiresAtMs: pending.expiresAtMs } : {}),
    ...(pending.approvalsRequired !== undefined
      ? { approvalsRequired: pending.approvalsRequired }
      : {}),
    ...(pending.escalation ? { escalation: pending.escalation } : {}),
  };
  await rememberDecision(session, request, decision);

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
  const sourceCalls: readonly ToolCallRequest[] =
    lastAssistant?.role === "assistant" && lastAssistant.toolCalls
      ? lastAssistant.toolCalls
      : [{ callId: pending.callId, name: pending.toolName, arguments: pending.arguments }];
  const batch = edited
    ? sourceCalls.map((call) =>
        call.callId === pending.callId
          ? { ...call, arguments: structuredClone(edited) }
          : call,
      )
    : sourceCalls;

  return runActionBatch(session, batch, pending.actionIndex, true);
}
