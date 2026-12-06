export class RuntimeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export class RetryableOperationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("RETRYABLE_OPERATION_ERROR", message, { retryable: true, details, cause });
  }
}

/**
 * A tool executed but failed in a way the model can understand and correct.
 * The message is returned to the model as the tool result.
 */
export class ToolExecutionError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("TOOL_EXECUTION_ERROR", message, { retryable: false, details });
  }
}

export class TerminalRunError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("TERMINAL_RUN_ERROR", message, { retryable: false, details, cause });
  }
}

export class PolicyViolationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("POLICY_VIOLATION", message, { retryable: false, details });
  }
}

export class BudgetExceededError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("BUDGET_EXCEEDED", message, { retryable: false, details });
  }
}

export class ValidationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("VALIDATION_ERROR", message, { retryable: false, details });
  }
}

export class StateTransitionError extends RuntimeError {
  constructor(from: string, to: string) {
    super("INVALID_STATE_TRANSITION", `Illegal RunState transition: ${from} -> ${to}`, {
      retryable: false,
      details: { from, to },
    });
  }
}

export class RunCancelledError extends RuntimeError {
  constructor(message = "Run cancelled") {
    super("RUN_CANCELLED", message, { retryable: false });
  }
}

export class ReplayCrashError extends RuntimeError {
  readonly opId: string;
  readonly phase: "before_commit" | "after_commit";

  constructor(opId: string, phase: "before_commit" | "after_commit") {
    super("REPLAY_CRASH_INJECTED", `Simulated crash ${phase} at operation ${opId}`, {
      retryable: true,
      details: { opId, phase },
    });
    this.opId = opId;
    this.phase = phase;
  }
}

export class ApprovalSuspensionSignal extends RuntimeError {
  readonly opId: string;

  constructor(opId: string, message = `Run suspended waiting for approval on ${opId}`) {
    super("APPROVAL_SUSPENDED", message, { retryable: false, details: { opId } });
    this.opId = opId;
  }
}

export class ContextWindowExceededError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONTEXT_WINDOW_EXCEEDED", message, { retryable: true, details });
  }
}

export class OutputValidationError extends RuntimeError {
  readonly issues: readonly { path: string; message: string }[];

  constructor(
    message: string,
    issues: readonly { path: string; message: string }[],
  ) {
    super("OUTPUT_VALIDATION_FAILED", message, {
      retryable: false,
      details: { issues },
    });
    this.issues = issues;
  }
}

export class ModelRetryExhaustedError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("MODEL_RETRY_EXHAUSTED", message, { retryable: true, details, cause });
  }
}

export class ResumeStateError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("RESUME_STATE_INVALID", message, { retryable: false, details });
  }
}

