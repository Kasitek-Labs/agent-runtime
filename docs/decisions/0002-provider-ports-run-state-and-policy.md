# ADR 0002: Provider Ports, Run State, and Policy Enforcement

> Status: accepted (v0.1)

## Context
Agent execution must remain portable across model providers, deterministic test doubles, and host environments without leaking provider-specific SDK types into core logic. Simultaneously, every tool invocation must enforce host-supplied authorization grants, argument validation, and resource budgets because the model is not an authorization principal.

## Options
1. **Provider-centric loop wrapping a specific model SDK:** Fast initial prototype, but couples state, tool formats, and error handling to one vendor SDK and mixes authorization into ad-hoc tool callbacks.
2. **Normalized contract ports (`ModelProviderPort`, `ToolPort`), serializable `RunState`, and explicit policy/context engines:** Core interacts solely through typed ports and a versioned state snapshot; policy and budget checks gate every action boundary.

## Decision
Adopt **Option 2**:
- **`ModelProviderPort`:** Accepts normalized instructions, sorted tool schemas, message history, model options, `AbortSignal`, and an optional `onDelta` streaming sink; returns a normalized response containing assistant message content, normalized `ToolRequest[]` (each with a protocol `callId`), `finishReason`, and token/cost usage.
- **`ToolPort` / `ToolDefinition`:** Declares `name`, `description`, JSON Schema `inputSchema`, optional `requiredGrants`, `requiresApproval` flag/predicate, and `execute(args, ctx)`.
- **Policy & Budget Gate (`PolicyEngine`):**
  - Verifies caller `RunIdentity.grants` against `tool.requiredGrants` before validation or execution; unauthorized calls never reach `tool.execute`.
  - Validates tool arguments against `inputSchema` using a zero-dependency validator; invalid arguments return a structured recoverable tool error to the model rather than crashing the run.
  - Enforces hard limits (`maxTurns`, `maxToolCalls`, `maxInputTokens`, `maxOutputTokens`, `maxTotalTokens`, `maxCostUsd`) and `AbortSignal` cancellation at every model and tool boundary.
- **Context Engine (`ContextEngine`):**
  - Builds model input without mutating host-owned input arrays.
  - Emits instructions followed by lexicographically sorted authorized tool definitions so repeated turns preserve a stable KV-cache prefix.
  - Fits conversation history within configured token budgets while preserving paired tool-call and tool-result protocol messages.
- **Versioned `RunState` & State Machine:**
  - `RunState` (`schemaVersion: 1`) holds `runId`, `status`, `turn`, `messages`, `counters`, and optional `pendingApproval`.
  - Transitions follow `07-lifecycle`: `Created → Preparing → BuildingContext → CallingModel → ExecutingActions | Waiting | Completed | Failed | Cancelled`. Explicit stop or budget exhaustion transitions any active state (`BuildingContext`, `CallingModel`, `ExecutingActions`, `Waiting`) to `Cancelled`. Terminal states are immutable against late callbacks.
- **Typed Error Model:** Distinguishes retryable operation errors (`RetryableOperationError`) from terminal run failures (`TerminalRunError`, `PolicyViolationError`, `BudgetExceededError`, `ValidationError`).

## Consequences
- **Benefits:** Provider-agnostic core, deterministic testing via `ScriptedModelAdapter`, predictable KV-cache prefix stability, and explicit security/budget invariants.
- **Costs:** Provider adapters must normalize request/response payloads and token accounting into contract types; initial JSON Schema validator supports the core draft-07/2020-12 subset needed for tool parameters.

## Verification
- Unit tests cover every allowed and disallowed `RunState` transition, terminal immutability, grant denial, schema validation failure, budget exhaustion, cancellation from every active state, and byte-identical prefix ordering across turns.

[Architecture decisions](README.md) · [Concepts and contracts](../architecture/concepts.md)
