# Context and data flow

> Status: Phase 2 (unreleased). Validated against the runtime implementation.

Context is assembled per model turn from instructions, conversation messages, authorized tool schemas, a per-input retrieval snapshot, and an optional persisted summary.

## Budget model

The context budget is derived from the model:

```text
W        = model.contextWindow
reserve  = max(model.maxOutputTokens, 10% of W, 4096), capped below W
usable   = W - reserve
soft     = 65% of usable   // background compaction
compact  = 80% of usable   // synchronous compaction
hardCap  = 95% of usable   // never send above
target   = 55% of usable   // after compaction
```

The host can override the window, ratios, reserve, and summarizer. It cannot disable the hard invariant. `contextMaxTokens` remains an optional legacy absolute override.

## Retrieval

Memory and knowledge are resolved **once per new user input**, journaled through the execution adapter, and stored in `RunState.enrichments`. Tool-loop turns reuse the snapshot. A follow-up or steer creates a new snapshot.

Retrieved material is inserted immediately before the triggering user message and wrapped in an untrusted `<reference_context>` block with source IDs, titles, URIs, scores, and metadata. Retrieval failure skips enrichment and emits an event unless the host marks it required.

## Compaction

Compaction is always on when a model window is known. It:

1. prunes oversized older tool outputs;
2. evicts the oldest real turns;
3. summarizes them with a configured summarizer or deterministic fallback;
4. persists a `CompactionRecord` with the message boundary and source hash;
5. retains the first user goal and recent raw turns;
6. truncates as a last resort so the request fits the hard cap.

Summaries use the `summary` role, not a synthetic user turn. The persisted record is re-applied on later turns and after resume.

## Memory writes

Memory writes are explicit policy:

- `none` — no writes;
- `final-output` — write the completed output once (default for v0.1 compatibility);
- `explicit` — only tools such as `remember` write.

## Budget outcomes

Turn, tool-call, token, cost, and duration limits are checked internally. Hitting a soft limit triggers an automatic wrap-up or a control-plane `Paused` outcome. The end user never receives `BUDGET_EXCEEDED` or a raw context-overflow error. The server may resume a paused run or render a normal product message for a commercial quota.

## Telemetry

Each turn emits `context.usage` with the model window, usable tokens, estimated input, usage ratio, and trigger. Compaction, retrieval, and truncation emit their own events. Token usage and cost are recorded per turn; cost requires known model pricing.
