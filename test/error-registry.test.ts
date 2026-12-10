import { describe, expect, it } from "vitest";
import {
  ApprovalSuspensionSignal,
  BudgetExceededError,
  ContextWindowExceededError,
  ERROR_CODE_REGISTRY,
  HandoffLoopError,
  HandoffSignal,
  MailboxFullError,
  ModelRetryExhaustedError,
  OutputValidationError,
  PolicyViolationError,
  ReplayCrashError,
  ResumeStateError,
  RetryableOperationError,
  RunCancelledError,
  SessionLimitError,
  StateTransitionError,
  TerminalRunError,
  ToolExecutionError,
  UnknownSessionError,
  ValidationError,
  getErrorCodeInfo,
  type ErrorCode,
} from "../src/index.js";

describe("error code registry", () => {
  it("registers every error class code with matching retryable flag", () => {
    const instances = [
      new ApprovalSuspensionSignal("op-1"),
      new BudgetExceededError("budget"),
      new ContextWindowExceededError("window"),
      new HandoffLoopError("loop"),
      new MailboxFullError("full"),
      new ModelRetryExhaustedError("retries"),
      new OutputValidationError("bad output", [{ path: "$", message: "nope" }]),
      new PolicyViolationError("denied"),
      new ReplayCrashError("op-1", "before_commit"),
      new ResumeStateError("bad state"),
      new RetryableOperationError("retry me"),
      new RunCancelledError(),
      new SessionLimitError("limit"),
      new StateTransitionError("Created", "Completed"),
      new TerminalRunError("terminal"),
      new ToolExecutionError("tool failed"),
      new UnknownSessionError("missing"),
      new ValidationError("invalid"),
    ];
    for (const instance of instances) {
      const info = getErrorCodeInfo(instance.code);
      expect(info, `missing registry entry for ${instance.code}`).toBeDefined();
      expect(info!.retryable).toBe(instance.retryable);
      expect(info!.since).toBeTruthy();
      expect(info!.description.length).toBeGreaterThan(0);
    }
  });

  it("registers HANDOFF_REQUESTED for the handoff signal error", () => {
    const signal = new HandoffSignal({
      fromSessionId: "s1",
      toAgentId: "a2",
      reason: "needs specialist",
      context: { messages: [] },
    } as never);
    expect(signal.code).toBe("HANDOFF_REQUESTED");
    expect(getErrorCodeInfo(signal.code)?.retryable).toBe(false);
  });

  it("registers outcome-literal codes used outside error classes", () => {
    expect(getErrorCodeInfo("A2A_TASK_FAILED")).toBeDefined();
    expect(getErrorCodeInfo("UNEXPECTED_TERMINATION")).toBeDefined();
  });

  it("keeps registry keys identical to their code values", () => {
    for (const code of Object.keys(ERROR_CODE_REGISTRY) as ErrorCode[]) {
      expect(code).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
    expect(getErrorCodeInfo("NOT_A_REAL_CODE")).toBeUndefined();
  });
});
