# KasiTek Runtime

A lightweight, open-source TypeScript runtime for building and running AI agents and multi-agent systems.

The runtime provides the core infrastructure for agent execution, including tool calling, context management, memory, and multi-agent orchestration. It is written in TypeScript, supports multiple model providers, and has zero runtime dependencies.

## Install

`@kasitek/runtime` is an ESM-only TypeScript library. It requires **Node.js 24 or newer** and has **zero runtime dependencies**.

```bash
npm install @kasitek/runtime
```

Or with pnpm:

```bash
pnpm add @kasitek/runtime
```

## Use in your project

Create an agent, give it a tool, and run it.

```typescript
import {
  createAgentRuntime,
  createProviderModelAdapter,
  type ToolDefinition,
} from "@kasitek/runtime";

const runtime = createAgentRuntime({
  model: createProviderModelAdapter({
    provider: "openai",
    apiKey: process.env.OPENAI_API_KEY,
  }),
});

const getTime: ToolDefinition = {
  name: "get_time",
  description: "Get the current time.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  execute: async () => ({
    time: new Date().toISOString(),
  }),
};

const result = await runtime.run(
  {
    id: "assistant",
    instructions: "You are a helpful assistant.",
    model: { model: "gpt-4o-mini" },
    tools: [getTime],
  },
  { prompt: "What time is it?" },
);

if (result.status === "Completed") {
  console.log(result.output);
}
```

`createProviderModelAdapter` supports OpenAI, Anthropic, Google, DeepSeek, OpenRouter, and other OpenAI-compatible providers. To run without an API key, use `createScriptedModelAdapter` — the [examples](examples/) use it throughout.

## Start from a template

```bash
npm create kasitek-runtime@latest my-agent
cd my-agent
npm install
npm run dev
```

The template includes a tool, a scripted fallback when no provider key is set, and a `.env.example` for a live model. See the [quickstart](docs/guides/quickstart.md) for the full walkthrough.

## Features

- **Model-agnostic:** Work with OpenAI, Anthropic, Google, DeepSeek, OpenRouter, and locally hosted models.
- **Tools & MCP:** Extend agents with custom tools, external APIs, and MCP servers.
- **Context management & memory:** Manage long-running conversations, compact context automatically, and integrate memory and knowledge providers.
- **Multi-agent orchestration:** Coordinate agents through delegation, handoffs, and agent-to-agent communication.
- **Human in the loop:** Require human approval before executing sensitive operations.
- **Durable execution:** Recover interrupted agent runs through a pluggable execution backend.
- **Execution controls:** Enforce limits on cost, execution time, turns, and tool calls.
- **Observability & testing:** Stream execution events, trace agent activity, and test agents deterministically.

## Examples

Runnable examples live in [`examples/`](examples/):

- [`streaming.mjs`](examples/streaming.mjs) — consume `text.delta` events.
- [`tools-and-approvals.mjs`](examples/tools-and-approvals.mjs) — suspend on a destructive tool and resume with an approval.
- [`multi-agent.mjs`](examples/multi-agent.mjs) — delegate from a supervisor to a specialist.
- [`cli.mjs`](examples/cli.mjs) — tools + streaming, with an optional live provider run.

All examples except `cli.mjs --live` use the scripted model adapter and run offline.

## Documentation

- [Quickstart](docs/guides/quickstart.md) — install, first run, tools, streaming, approvals, delegation, and durable execution.
- [API reference](docs/api/README.md) — runtime methods, agent and tool contracts, run outcomes, events, and adapters.
- [Architecture](docs/README.md) — component design, execution lifecycle, and decision records.
- [Benchmarks](docs/benchmarks.md) — published baseline numbers with methodology and a nightly regression gate.
- [Security policy](SECURITY.md)

## Development

Contributing to the runtime itself requires Node.js 24+ and pnpm.

```bash
pnpm install
pnpm build
pnpm test
pnpm verify
```

`pnpm verify` runs boundary checks, typecheck, build, tests, and packs the tarball to validate the published artifact. To run the local CLI example:

```bash
pnpm cli
pnpm cli -- --live   # requires OPENAI_API_KEY
```

See the [contributing guide](CONTRIBUTING.md) for the rest of the workflow.

## Related projects

Use the Agent Runtime on its own or alongside these projects.

| Project | Description |
|---|---|
| [KasiTek Execution](https://github.com/Kasitek-Labs/execution) | Durable execution, scheduling, and workload management. |
| [KasiTek Agents](https://github.com/Kasitek-Labs/agents) | Self-hostable platform for deploying, managing, and operating AI agents. |
| [Evals](https://github.com/Kasitek-Labs/evals) | Evaluate agent behaviour, reliability, and performance. |

## License

Apache-2.0 — see [LICENSE](LICENSE).
