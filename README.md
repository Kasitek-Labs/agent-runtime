# kasitek-agent-runtime

An open-source, embeddable, zero-dependency ESM TypeScript library for executing AI agents with explicit contracts, KV-cache-friendly context assembly, policy/budget enforcement, and pluggable local or replay/durable execution adapters.

> Status: **v0.1** (Slice 0 & Drop 1 implemented). Targets Node.js `>=24` and Bun using standard Web APIs in core (`fetch`, `AbortSignal`, `crypto`, `AsyncIterable`).

## Scope & Boundaries

- **Embeddable library:** Pure ESM TypeScript package (`"type": "module"`) — zero runtime dependencies, zero HTTP server, zero database client, and zero mandatory external engine dependency.
- **Host- & backend-agnostic:** Runs in-process via `LocalExecutionAdapter`, supports deterministic crash-replay and approval suspend/resume tests via `ReplayTestAdapter`, and delegates external durability behind `ExecutionAdapter`.
- **Server layer:** Multi-tenancy, agent registry, conversations, REST/SSE APIs, and worker hosting live in [`kasitek-agent-server`](../kasitek-agent-server).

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

## Commands

```bash
pnpm verify           # check:boundaries + typecheck + build + test + pack:verify
pnpm cli              # run standalone example (scripted, or live with OPENAI_API_KEY)
pnpm bench            # run cold-start, sequential, and concurrent micro-benchmarks
```

## Documentation

- [Documentation index](docs/README.md)
- [Offline architecture atlas](docs/atlas.html)
- [Architecture decisions (ADRs)](docs/decisions/README.md)
- [System context](docs/architecture/context.md)
- [Component architecture](docs/architecture/components.md)
- [Dependency rules](docs/architecture/dependencies.md)
- [Contributing](CONTRIBUTING.md)
