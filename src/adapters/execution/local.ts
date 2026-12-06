import {
  ApprovalSuspensionSignal,
  type ApprovalDecision,
  type ApprovalRequest,
  type ExecutionAdapter,
  type ExecutionStepContext,
} from "../../contracts/index.js";

export interface LocalExecutionAdapterOptions {
  onApproval?: (request: ApprovalRequest) => Promise<ApprovalDecision> | ApprovalDecision;
}

export class LocalExecutionAdapter implements ExecutionAdapter {
  readonly id = "local";
  readonly supportsBatchApprovals = true;
  private readonly onApproval?: (
    request: ApprovalRequest,
  ) => Promise<ApprovalDecision> | ApprovalDecision;

  constructor(options: LocalExecutionAdapterOptions = {}) {
    this.onApproval = options.onApproval;
  }

  async executeStep<T>(_context: ExecutionStepContext, fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  async awaitApproval(
    context: ExecutionStepContext,
    request: ApprovalRequest,
  ): Promise<ApprovalDecision> {
    if (!this.onApproval) {
      throw new ApprovalSuspensionSignal(context.opId);
    }
    return this.onApproval(request);
  }
}

export function createLocalExecutionAdapter(
  options?: LocalExecutionAdapterOptions,
): LocalExecutionAdapter {
  return new LocalExecutionAdapter(options);
}
