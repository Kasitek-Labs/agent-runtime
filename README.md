# agent-runtime

An open-source, embeddable, zero-dependency ESM TypeScript library for executing AI agents with explicit contracts, KV-cache-friendly context assembly, policy/budget enforcement, and pluggable local or replay/durable execution adapters.

> Status: **unreleased**. The package stays at `0.0.0` and `private` until the first end-to-end release. Internal phase labels are not public versions. Targets Node.js `>=24` and Bun using standard Web APIs in core (`fetch`, `AbortSignal`, `crypto`, `AsyncIterable`).

> Repository: [`iamenochchirima/agent-runtime`](https://github.com/iamenochchirima/agent-runtime). The package name remains `kasitek-agent-runtime` until the first release; only the repository and checkout directory use the unprefixed name.

## Scope & Boundaries

- **Embeddable library:** Pure ESM TypeScript package (`"type": "module"`) — zero runtime dependencies, zero HTTP server, zero database client, and zero mandatory external engine dependency.
- **Host- & backend-agnostic:** Runs in-process via `LocalExecutionAdapter`, supports deterministic crash-replay and approval suspend/resume tests via `ReplayTestAdapter`, and delegates external durability behind `ExecutionAdapter`.
- **Server layer:** Multi-tenancy, agent registry, conversations, REST/SSE APIs, and worker hosting live in [`agent-server`](../agent-server).

## Related repositories

- [`agent-server`](https://github.com/iamenochchirima/agent-server) — API/worker server that embeds this runtime.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.
- [`evals`](https://github.com/iamenochchirima/evals) — standalone evaluation harness for agents.

## Package Entrypoints

- `kasitek-agent-runtime` — `createAgentRuntime`, `runAgent`, `streamAgent`, and core contracts
- `kasitek-agent-runtime/contracts` — `RunState`, `RunEvent`, `ModelProviderPort`, `ToolPort`, `ExecutionAdapter`, and typed error classes
- `kasitek-agent-runtime/adapters/local` — `createLocalExecutionAdapter`
- `kasitek-agent-runtime/adapters/replay` — `createReplayTestAdapter`
- `kasitek-agent-runtime/adapters/scripted-model` — `createScriptedModelAdapter`
- `kasitek-agent-runtime/adapters/openai-fetch` — `createOpenAICompatibleFetchAdapter`
- `kasitek-agent-runtime/adapters/openai-responses-fetch` — `createOpenAIResponsesFetchAdapter`
- `kasitek-agent-runtime/adapters/anthropic-fetch` — `createAnthropicFetchAdapter`
- `kasitek-agent-runtime/adapters/google-fetch` — `createGoogleGeminiFetchAdapter`
- `kasitek-agent-runtime/adapters/providers` — `createMultiProviderModelAdapter` (25+ presets + custom provider router)
- `kasitek-agent-runtime/adapters/memory` — `createInMemoryMemoryAdapter`, `createInMemoryKnowledgeAdapter`
- `kasitek-agent-runtime/adapters/mcp` — `createMcpToolAdapter`
- `createKnowledgeSearchTool` / `createRememberTool` — first-class agentic RAG and explicit memory tools
- `resolveContextPolicy` — model-derived context budget and compaction thresholds
- `kasitek-agent-runtime/adapters/telemetry` — `createOpenTelemetrySink` for host-supplied OTel tracers

## Context and budget defaults

- Context window comes from model capabilities; the host can override it.
- Compaction is always on when a window is known.
- Background compaction at **65%** of usable context; synchronous compaction at **80%**; hard cap at **95%**; post-compaction target at **55%**.
- Output reserve is `max(model.maxOutputTokens, 10% of window, 4096)`, capped below the window.
- Tool results are capped at `min(12K tokens, 10% of usable context)`.
- Safety defaults: `maxTurns=50`, `maxToolCalls=200`, `maxDurationMs=30m`.
- Soft limits wrap up or return a control-plane `Paused` outcome; they do not surface as `BUDGET_EXCEEDED`.

## Commands

```bash
pnpm verify           # check:boundaries + typecheck + build + test + pack:verify
pnpm cli              # run standalone example (scripted, or live with OPENAI_API_KEY)
pnpm bench            # run cold-start, sequential, and concurrent micro-benchmarks
pnpm bench:context    # run the 1M-token context assembly/compaction benchmark
```

## Documentation

- [Documentation index](docs/README.md)
- [Offline architecture atlas](docs/atlas.html)
- [Architecture decisions (ADRs)](docs/decisions/README.md)
- [System context](docs/architecture/context.md)
- [Component architecture](docs/architecture/components.md)
- [Dependency rules](docs/architecture/dependencies.md)
- [Contributing](CONTRIBUTING.md)
