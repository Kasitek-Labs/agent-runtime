import {
  ReplayCrashError,
  RunCancelledError,
  type AgentDefinition,
  type ApprovalDecision,
  type ExecutionAdapter,
  type ModelProviderPort,
  type RunEvent,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunState,
} from "../contracts/index.js";
import { assertNotAborted } from "../policy/index.js";
import { resumePendingApproval } from "./action-executor.js";
import { runToolCallingLoop } from "./loop-strategy.js";
import {
  buildInitialMessages,
  createRunSession,
  setRunStatus,
  settleCancelled,
  settleFailed,
  toErrorMessage,
  validateAgentDefinition,
} from "./run-context.js";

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
  const session = createRunSession({
    runId,
    agent,
    identity,
    model,
    executionAdapter,
    signal,
    onEvent,
    resumeFromState,
  });

  try {
    session.emit({
      type: "run.started",
      runId,
      agentId: agent.id,
      timestampMs: Date.now(),
    });

    session.toolMap = validateAgentDefinition(agent);
    assertNotAborted(signal);

    if (resumeFromState) {
      const suspended = await resumePendingApproval(session, approvalDecision);
      if (suspended) return suspended;
    } else {
      await setRunStatus(session, "Preparing");
      session.state.messages = buildInitialMessages(input);
      assertNotAborted(signal);
      await setRunStatus(session, "BuildingContext");
    }

    return await runToolCallingLoop(session);
  } catch (err) {
    if (err instanceof ReplayCrashError) {
      throw err;
    }
    if (err instanceof RunCancelledError || signal?.aborted) {
      return settleCancelled(session, toErrorMessage(err));
    }
    return settleFailed(session, err);
  }
}
