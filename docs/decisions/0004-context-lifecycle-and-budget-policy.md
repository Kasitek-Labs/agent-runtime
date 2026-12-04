# ADR 0004: Context lifecycle, budget policy, and memory writes

> Status: accepted (Phase 2, unreleased)

## Context

v0.1 compaction was opt-in and depended on a host-supplied absolute token count. It had no model window, no output reserve, no persisted summary, and retrieval ran on every tool turn. Budget exhaustion surfaced as a terminal `BUDGET_EXCEEDED` failure. Those choices are unsafe for long-running production agents.

## Decision

1. **Context is model-relative.** The runtime derives the window from model capabilities, with an explicit override. It reserves output tokens and applies a hard invariant: input plus reserved output never exceeds the usable window.
2. **Compaction is always on.** Default thresholds are 65% (background), 80% (synchronous), 95% (hard cap), and 55% (post-compaction target). The host configures the strategy and thresholds, not whether the runtime may overflow.
3. **Retrieval is a per-input snapshot.** Memory and knowledge resolve once per new user input, are journaled through `ExecutionAdapter`, and are reused for tool turns. Retrieved content is untrusted reference data with provenance.
4. **Summaries are persisted.** A `CompactionRecord` stores the summary, message boundary, source hash, token count, and strategy. The summary uses a first-class `summary` role and is re-applied on later turns and after resume.
5. **Budget outcomes are internal.** Soft limits trigger wrap-up or a control-plane `Paused` outcome. `Failed` is reserved for real faults. No runtime limit reason or raw error is exposed to the end user.
6. **Memory writes are policy-driven.** `none`, `final-output`, and `explicit` are supported; thread and principal scopes are carried through the contracts.
7. **Tool results are bounded at ingestion.** The default cap is `min(12K tokens, 10% of usable window)`, with truncation metadata and an optional artifact path.

## Consequences

- Benefits: no intentional over-window requests, deterministic replay, stable retrieval, bounded memory/event size, and a user experience without budget errors.
- Costs: model capability metadata must be accurate; summarization may add latency unless background mode is used; legacy `contextMaxTokens` remains as a compatibility override.
- Risks: a provider tokenizer may disagree with the local estimate. The runtime keeps a reserve and a provider-overflow retry with a smaller request.

## Verification

- Unit tests cover model-derived thresholds, summary persistence, tool-result caps, once-per-input retrieval, wrap-up, paused/resume, cost accounting, output-schema retry, hooks, and state migration.
- `pnpm verify` runs boundary checks, typecheck, build, tests, and package verification.
