# Run lifecycle

> Status: proposed v0.1. Validate against implementation as it evolves.

Logical states include created, preparing, building context, calling model, executing actions, waiting and terminal outcomes. These are not the execution engine’s queue states. A wait may release an execution slot if the selected backend supports durable suspension.

## Invariants
- A terminal result cannot be silently replaced by a late action result.
- A tool result is attached to the originating call ID.
- Limits and cancellation propagate to child operations; cancellation does not undo an external effect.
- Recovery restores committed logical state using versioned data and stable operation IDs.

Any active state (`BuildingContext`, `CallingModel`, `ExecutingActions`, or `Waiting`) may transition to `Cancelled` on explicit stop or budget exhaustion, and a human-approval wait may either resume into `ExecutingActions` (approved) or return a structured denial to `BuildingContext`. The complete transition table and cancellation race policy are still to be specified. Test every allowed transition and reject illegal transitions; distinguish retryable operation errors from terminal run failures.

## Diagram

![Run lifecycle](../diagrams/07-lifecycle.svg)

[Editable Mermaid source](../diagrams/07-lifecycle.mmd) · [Documentation index](../README.md)
