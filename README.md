# agent-runtime

**The agent loop, without the platform.**

`agent-runtime` is an embeddable TypeScript core for running an agent turn: assemble context, call a model, execute tools, enforce policy and budgets, emit events, and stop at a resumable boundary. It has zero runtime dependencies and no server, database, or queue of its own.

```ts
import { createAgentRuntime } from "@kasitek/agent-runtime";
```

- Runs in-process on Node.js 24+ and Bun.
- Keeps the agent loop independent of any provider, transport, or database.
- Makes every model and tool call a replayable step.
- Lets the host choose local, replay, or durable execution.

## Where it fits

`agent-runtime` is the engine inside a host. [`agent-server`](https://github.com/iamenochchirima/agent-server) is the control plane; [`execution-engine`](https://github.com/iamenochchirima/execution-engine) is the durable backend used in engine mode.

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    UI["Operator UI"]
    SDK["API clients / SDKs"]
    EV["evals"]
  end

  subgraph Server["agent-server"]
    API["REST + SSE API"]
    STATE["agents · sessions · runs"]
    OUTBOX["outbox / dispatcher"]
    WORKER["workers"]
  end

  subgraph Runtime["agent-runtime"]
    LOOP["agent loop"]
    CTX["context · policy · budgets"]
    PORTS["model · tool · MCP adapters"]
  end

  ENGINE["execution-engine<br/>leases · steps · journal"]
  MODELS["model providers"]
  TOOLS["tools · MCP · knowledge"]

  UI --> API
  SDK --> API
  EV -->|run + grade| API
  API --> STATE --> OUTBOX
  OUTBOX -->|inline / queue| WORKER
  OUTBOX -->|engine mode| ENGINE
  ENGINE -->|lease| WORKER
  WORKER --> LOOP --> CTX --> PORTS
  PORTS --> MODELS
  PORTS --> TOOLS

  classDef current fill:#fff3cd,stroke:#b8860b,stroke-width:2px
  class LOOP,CTX,PORTS current
```

## The loop

```mermaid
flowchart LR
  INPUT["input + definition"] --> CONTEXT["assemble context"]
  CONTEXT --> MODEL["model call"]
  MODEL -->|final answer| OUTCOME["outcome"]
  MODEL -->|tool calls| POLICY["validate + approve"]
  POLICY --> TOOL["execute tool"]
  TOOL --> CONTEXT
```

Every pass through the loop is explicit. Context is budgeted. Tool calls are validated and authorized. Events are typed. A run ends as `Completed`, `Failed`, `Cancelled`, `Waiting`, or `Paused` — never as an ambiguous “still thinking”.

## Execution adapters

The loop does not know where durability comes from. That is an adapter decision.

| Adapter | Use it for |
|---|---|
| `createLocalExecutionAdapter()` | In-process runs, local development, simple workers |
| `createReplayTestAdapter()` | Deterministic crash-replay and approval tests |
| Durable adapter from [`execution-engine`](https://github.com/iamenochchirima/execution-engine) | Leased runs, committed steps, crash recovery |

A committed step must never be executed twice. The adapter boundary is what makes that possible without baking storage into the agent loop.

## Quick start

```bash
pnpm install
pnpm build
pnpm cli        # scripted run, or live with OPENAI_API_KEY
pnpm test
```

A scripted run needs no provider credentials:

```ts
import { createAgentRuntime, createScriptedModelAdapter } from "@kasitek/agent-runtime";

const model = createScriptedModelAdapter([
  { content: "Refunds are available within 30 days." },
]);

const outcome = await createAgentRuntime({ model }).run(
  {
    id: "faq",
    instructions: "Answer from the refund policy.",
    model: { model: "scripted" },
  },
  { prompt: "Can I get a refund after 45 days?" },
);

console.log(outcome.status, outcome.output);
```

Swap `createScriptedModelAdapter` for `createOpenAICompatibleFetchAdapter`, `createAnthropicFetchAdapter`, `createGoogleGeminiFetchAdapter`, or the multi-provider router. The loop does not change.

## Context and budgets

The runtime assumes context is finite and makes the trade-offs explicit.

| Guard | Default |
|---|---|
| Background compaction | 65% of usable context |
| Synchronous compaction | 80% |
| Hard context cap | 95% |
| Post-compaction target | 55% |
| Output reserve | `max(maxOutputTokens, 10%, 4096)`, capped below the window |
| Tool result cap | `min(12K tokens, 10% of usable context)` |
| Run limits | 50 turns, 200 tool calls, 30 minutes |

Soft limits wrap up or return `Paused`; hard budget violations surface as `BUDGET_EXCEEDED`.

## What’s in the package

| Entry point | What it gives you |
|---|---|
| `@kasitek/agent-runtime` | `createAgentRuntime`, `runAgent`, `streamAgent`, contracts |
| `@kasitek/agent-runtime/contracts` | Run state, events, ports, policy types, error classes |
| `@kasitek/agent-runtime/adapters/local` | In-process execution |
| `@kasitek/agent-runtime/adapters/replay` | Deterministic replay for tests |
| `@kasitek/agent-runtime/adapters/scripted-model` | Scripted model turns |
| `@kasitek/agent-runtime/adapters/openai-fetch` | OpenAI-compatible chat |
| `@kasitek/agent-runtime/adapters/openai-responses-fetch` | OpenAI Responses API |
| `@kasitek/agent-runtime/adapters/anthropic-fetch` | Anthropic |
| `@kasitek/agent-runtime/adapters/google-fetch` | Google Gemini |
| `@kasitek/agent-runtime/adapters/providers` | 25+ provider presets and custom routing |
| `@kasitek/agent-runtime/adapters/mcp` | MCP tool transport |
| `@kasitek/agent-runtime/adapters/memory` | In-memory memory and knowledge ports |
| `@kasitek/agent-runtime/adapters/telemetry` | Host-supplied OpenTelemetry tracing |

Knowledge and memory are first-class tools (`createKnowledgeSearchTool`, `createRememberTool`), not hidden prompt tricks.

## Design rules

- **Core stays dependency-free.** No HTTP server, database client, or Node built-in in the core loop.
- **Ports over vendors.** Model, tool, memory, knowledge, and execution backends are interfaces.
- **Stable operation identity.** A step has one identity across retries and recovery.
- **Events are the contract.** Hosts observe runs through typed events, not internal state.
- **No silent side effects.** External tool calls are never blindly retried.

## Documentation

- [Concepts and contracts](docs/architecture/concepts.md)
- [Execution lifecycle](docs/execution/lifecycle.md)
- [Execution flow](docs/execution/execution-flow.md)
- [Context and budget policy](docs/execution/context.md)
- [Execution adapter decision](docs/decisions/0003-execution-adapter-and-operation-identity.md)
- [Architecture decisions](docs/decisions/README.md)
- [Contributing](CONTRIBUTING.md)

- [Security policy](SECURITY.md)

## Related repositories

- [`agent-server`](https://github.com/iamenochchirima/agent-server) — API/worker control plane that embeds this runtime.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.
- [`evals`](https://github.com/iamenochchirima/evals) — evaluation harness for measuring agent quality.
