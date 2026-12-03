# ADR 0003: Execution Adapter Boundary and Operation Identity

> Status: accepted (v0.1)

## Context
`kasitek-agent-runtime` must run in-process with zero durable infrastructure (`LocalExecutionAdapter`) while preserving an exact step boundary so external durable backends (such as `kasitek-execution-engine`) and crash-replay tests (`ReplayTestAdapter`) can record outcomes, avoid re-executing committed LLM/tool calls on recovery, and suspend/resume on human approvals.

## Options
1. **Direct model/tool calls inside the loop with optional post-run hooks:** Simplest local code, but impossible to replay committed steps or suspend mid-run without rewriting the coordinator later.
2. **`ExecutionAdapter` port wrapping every model call, tool invocation, and wait boundary with deterministic `opId`:** The coordinator routes external operations through `step(opId, input, fn)` and `awaitApproval(opId, request)`.

## Decision
Adopt **Option 2**:
- **`ExecutionAdapter` Port:**
  - `executeStep<T>(opId: string, kind: "model" | "tool", fn: () => Promise<T>): Promise<T>` wraps both model inference turns and individual authorized tool invocations.
  - `awaitApproval(opId: string, request: ApprovalRequest): Promise<ApprovalDecision>` represents a durable suspension point (`Waiting` state) when a tool requires human approval.
- **Deterministic Operation Identity (`opId`):**
  - Model step: `${runId}:t${turn}:model`
  - Tool step: `${runId}:t${turn}:tool:${actionIndex}:${callId}`
  - Approval step: `${runId}:t${turn}:approval:${actionIndex}:${callId}`
  - Operation IDs are pure functions of `(runId, turn, stepKind, actionIndex, callId)` so replaying a run from its initial inputs produces identical IDs across process restarts.
- **Initial Drop 1 Implementations:**
  - `LocalExecutionAdapter`: executes `fn()` directly in-process with zero persistence overhead and rejects or delegates approvals via an optional local handler. No crash recovery guarantee is implied.
  - `ReplayTestAdapter`: maintains an in-memory committed journal keyed by `opId` plus committed `RunState` snapshots, supports fault injection (`crashBeforeCommitAtOpId`, `crashAfterCommitAtOpId`), and supports pausing at `Waiting` and resuming with an explicit `ApprovalDecision` (`approved` → `ExecutingActions`, `denied` → structured denial appended for `BuildingContext`).
- **Side-Effect Boundary:** An external tool effect may complete before its outcome is committed by a backend; adapters must never promise exactly-once external side effects without idempotent tool providers or explicit reconciliation.

## Consequences
- **Benefits:** One coordinator codebase supports zero-overhead local runs, deterministic crash-replay testing in CI, and future integration with `kasitek-execution-engine` without changing loop logic.
- **Costs:** Model and tool inputs/outputs crossing `step()` must remain JSON-serializable so durable adapters and `ReplayTestAdapter` can persist and replay them cleanly.

## Verification
- `ReplayTestAdapter` tests verify that crashing after a committed model step and resuming reproduces the exact final output without invoking `ModelProviderPort` a second time for the committed `opId`, and that approval suspend/approve/deny paths match `07-lifecycle`.

[Architecture decisions](README.md) · [Concurrency and recovery](../execution/concurrency-recovery.md)
