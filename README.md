# KasiTek Labs Agent Runtime

A lightweight, open-source runtime for building and running AI agents and multi-agent systems.

The runtime provides the core infrastructure for agent execution, including tool calling, context management, memory, and multi-agent orchestration. It is written in TypeScript, supports multiple model providers, and has zero runtime dependencies.

## Features

- **Model-agnostic:** Work with OpenAI, Anthropic, Google, DeepSeek, OpenRouter, and locally hosted models.
- **Tools & MCP:** Extend agents with custom tools, external APIs, and MCP servers.
- **Context management & memory:** Manage long-running conversations, compact context automatically, and integrate memory and knowledge providers.
- **Multi-agent orchestration:** Coordinate agents through delegation, handoffs, and agent-to-agent communication.
- **Human in the loop:** Require human approval before executing sensitive operations.
- **Durable execution:** Recover interrupted agent runs through a pluggable execution backend.
- **Execution controls:** Enforce limits on cost, execution time, turns, and tool calls.
- **Observability & testing:** Stream execution events, trace agent activity, and test agents deterministically.

## Example

Create an agent and give it access to a tool.

```typescript
import {
  createAgentRuntime,
  createProviderModelAdapter,
  type ToolDefinition,
} from "@kasitek/agent-runtime";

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

Explore more [examples](examples/) for streaming, multi-agent orchestration, approvals, and durable execution.

## Getting started

Requires Node.js 24+ and pnpm.

```bash
pnpm install
pnpm build
pnpm cli
```

To run the example with a live model, configure your `OPENAI_API_KEY` and run:

```bash
pnpm cli -- --live
```

## Related projects

Use the Agent Runtime on its own or alongside these projects.

| Project | Description |
|---|---|
| [Execution Engine](https://github.com/Kasitek-Labs/execution-engine) | Durable execution, scheduling, and workload management. |
| [KasiTek Agents](https://github.com/Kasitek-Labs/agents) | Self-hostable platform for deploying, managing, and operating AI agents. |
| [Evals](https://github.com/Kasitek-Labs/evals) | Evaluate agent behaviour, reliability, and performance. |

## Documentation

- [Documentation](docs/README.md) — architecture, configuration, execution lifecycle, and advanced usage.
- [Security policy](SECURITY.md)

## Contributing

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) to get started.
