# Event stream protocol

> Status: Phase 2 (unreleased). Stable contract for server-side SSE/WebSocket projections.

The runtime emits `RunEvent` values. The server owns the public wire format; it should filter control-plane events with `toPublicRunEvent`.

## Ordering

A model turn emits:

```text
turn.started
step.started(context)
context.retrieval?           // once per user input
context.usage
context.compacted?
step.completed(context)
step.started(model)
message.started
text.delta* | reasoning.delta* | tool_call.delta*
message.completed
step.completed(model)
turn.completed
step.started(tools)?         // only when tools run
tool.requested*
tool.completed* | tool.truncated* | tool.timed_out*
step.completed(tools)?
```

## Message assembly

- `message.started` carries a stable `messageId`.
- Every `text.delta` and `reasoning.delta` for that assistant message carries the same `messageId`.
- `message.completed` carries the final content and normalized tool calls.
- Tool calls and results also appear as discrete `tool.*` events, correlated by `callId`.

## Public vs internal

`toPublicRunEvent` drops events marked `internal`:

- `run.limit_approaching`
- `run.wrapup_started`
- `run.auto_continued`
- `run.paused`

The server may still consume them for auto-resume, budget extension, or product-level messaging. They must not be rendered as raw errors.

## Persistence

`RunState.messages` carries message IDs, so a resumed or forked run keeps the same identity. Persist `RunState` with `schemaVersion: 2` and migrate v1 states with `migrateRunState`.
