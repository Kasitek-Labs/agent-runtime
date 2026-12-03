import {
  ApprovalSuspensionSignal,
  ReplayCrashError,
  type ApprovalDecision,
  type ApprovalRequest,
  type ExecutionAdapter,
  type ExecutionStepContext,
  type RunState,
} from "../../contracts/index.js";

export interface ReplayTestAdapterOptions {
  crashBeforeCommitAtOpId?: string;
  crashAfterCommitAtOpId?: string;
  initialApprovals?: Record<string, ApprovalDecision>;
}

export class ReplayTestAdapter implements ExecutionAdapter {
  readonly id = "replay-test";
  private readonly journal = new Map<string, unknown>();
  private readonly approvals = new Map<string, ApprovalDecision>();
  private readonly firedCrashBefore = new Set<string>();
  private readonly firedCrashAfter = new Set<string>();
  readonly stateHistory: RunState[] = [];
  readonly executedOpIds: string[] = [];
  readonly replayedOpIds: string[] = [];

  private crashBeforeCommitAtOpId?: string;
  private crashAfterCommitAtOpId?: string;

  constructor(options: ReplayTestAdapterOptions = {}) {
    this.crashBeforeCommitAtOpId = options.crashBeforeCommitAtOpId;
    this.crashAfterCommitAtOpId = options.crashAfterCommitAtOpId;
    if (options.initialApprovals) {
      for (const [opId, decision] of Object.entries(options.initialApprovals)) {
        this.approvals.set(opId, structuredClone(decision));
      }
    }
  }

  supplyApproval(opId: string, decision: ApprovalDecision): void {
    this.approvals.set(opId, structuredClone(decision));
  }

  hasCommitted(opId: string): boolean {
    return this.journal.has(opId);
  }

  getCommittedResult<T>(opId: string): T | undefined {
    if (!this.journal.has(opId)) return undefined;
    return structuredClone(this.journal.get(opId)) as T;
  }

  getLastCommittedState(): RunState | undefined {
    const last = this.stateHistory[this.stateHistory.length - 1];
    return last ? structuredClone(last) : undefined;
  }

  setCrashBeforeCommit(opId: string | undefined): void {
    this.crashBeforeCommitAtOpId = opId;
  }

  setCrashAfterCommit(opId: string | undefined): void {
    this.crashAfterCommitAtOpId = opId;
  }

  onStateTransition(state: RunState): void {
    this.stateHistory.push(structuredClone(state));
  }

  async executeStep<T>(ctx: ExecutionStepContext, fn: () => Promise<T>): Promise<T> {
    if (this.journal.has(ctx.opId)) {
      this.replayedOpIds.push(ctx.opId);
      return structuredClone(this.journal.get(ctx.opId)) as T;
    }

    const result = await fn();
    this.executedOpIds.push(ctx.opId);

    if (
      this.crashBeforeCommitAtOpId === ctx.opId &&
      !this.firedCrashBefore.has(ctx.opId)
    ) {
      this.firedCrashBefore.add(ctx.opId);
      throw new ReplayCrashError(ctx.opId, "before_commit");
    }

    this.journal.set(ctx.opId, structuredClone(result));

    if (
      this.crashAfterCommitAtOpId === ctx.opId &&
      !this.firedCrashAfter.has(ctx.opId)
    ) {
      this.firedCrashAfter.add(ctx.opId);
      throw new ReplayCrashError(ctx.opId, "after_commit");
    }

    return result;
  }

  async awaitApproval(
    ctx: ExecutionStepContext,
    _request: ApprovalRequest,
  ): Promise<ApprovalDecision> {
    const decision = this.approvals.get(ctx.opId);
    if (!decision) {
      throw new ApprovalSuspensionSignal(ctx.opId);
    }
    return structuredClone(decision);
  }
}

export function createReplayTestAdapter(
  options?: ReplayTestAdapterOptions,
): ReplayTestAdapter {
  return new ReplayTestAdapter(options);
}
