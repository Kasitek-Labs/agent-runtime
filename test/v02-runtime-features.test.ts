import { describe, expect, it } from "vitest";
import {
  RetryableOperationError,
  TerminalRunError,
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createDelegationTool,
  createInMemoryMemoryAdapter,
  createOpenAICompatibleFetchAdapter,
  createScriptedModelAdapter,
  toPublicRunEvent,
  type AgentDefinition,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "feature-agent",
    instructions: "Test",
    model: { model: "scripted", maxOutputTokens: 1000 },
    context: { contextWindow: 10_000 },
    ...overrides,
  };
}

describe("v0.2 runtime features", () => {
  it("retries retryable model errors with backoff", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { error: new RetryableOperationError("429 rate limited") },
      { content: "ok" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ retry: { maxAttempts: 2, baseDelayMs: 1 } }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls).toHaveLength(2);
    expect(events.some((event) => event.type === "run.retried")).toBe(true);
  });

  it("falls back to another model after a terminal provider failure", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { error: new TerminalRunError("primary is down") },
      { content: "fallback answer" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ model: { model: "primary", fallbacks: [{ model: "backup" }] } }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "run.fallback")).toBe(true);
    expect(model.calls[1]?.model).toBe("backup");
  });

  it("executes DSML tool calls emitted as assistant content", async () => {
    const zeroWidth = "\u200B";
    const bar = "\uFF5C";
    const content = [
      `<${zeroWidth}${bar}DSML${bar}calls>`,
      `<${zeroWidth}${bar}DSML${bar}invoke name="search_tools">`,
      `<${zeroWidth}${bar}DSML${bar}parameter name="query" string="true">archive_item<${zeroWidth}/${bar}DSML${bar}parameter>`,
      `<${zeroWidth}/${bar}DSML${bar}invoke>`,
      `<${zeroWidth}/${bar}DSML${bar}calls>`,
    ].join("\n");
    let executions = 0;
    const model = createScriptedModelAdapter([{ content }, { content: "done" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "search_tools",
            description: "Search",
            inputSchema: { type: "object", properties: { query: { type: "string" } } },
            execute: async (args) => {
              executions += 1;
              return { loaded: [args.query] };
            },
          },
        ],
      }),
      { prompt: "delete the test item" },
    );

    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(
      model.calls[1]?.messages.some(
        (message) =>
          message.role === "tool" && JSON.stringify(message.content).includes("archive_item"),
      ),
    ).toBe(true);
    expect(result.status === "Completed" ? result.output : undefined).toBe("done");
  });

  it("does not re-execute an identical tool call in the same run", async () => {
    let executions = 0;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: "hello" } }] },
      { toolCalls: [{ callId: "c2", name: "echo", arguments: { value: "hello" } }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "echo",
            description: "Echo",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
            execute: async (args) => {
              executions += 1;
              return args;
            },
          },
        ],
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    const repeated = model.calls[2]?.messages.find(
      (message) => message.role === "tool" && JSON.stringify(message.content).includes("repeated"),
    );
    expect(repeated).toBeTruthy();
  });

  it("allows many distinct calls to the same tool in one run", async () => {
    let executions = 0;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: "1" } }] },
      { toolCalls: [{ callId: "c2", name: "echo", arguments: { value: "2" } }] },
      { toolCalls: [{ callId: "c3", name: "echo", arguments: { value: "3" } }] },
      { toolCalls: [{ callId: "c4", name: "echo", arguments: { value: "4" } }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "echo",
            description: "Echo",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
            execute: async (args) => {
              executions += 1;
              return args;
            },
          },
        ],
        limits: { maxCallsPerTool: 3 },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(executions).toBe(4);
    expect(result.status === "Completed" ? result.finishReason : undefined).toBe("stop");
  });

  it("wraps up after repeated identical calls instead of a per-tool cap", async () => {
    let executions = 0;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: "same" } }] },
      { toolCalls: [{ callId: "c2", name: "echo", arguments: { value: "same" } }] },
      { toolCalls: [{ callId: "c3", name: "echo", arguments: { value: "same" } }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "echo",
            description: "Echo",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
            execute: async (args) => {
              executions += 1;
              return args;
            },
          },
        ],
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(result.status === "Completed" ? result.finishReason : undefined).toBe("budget");
    expect(result.state.wrapUpReason).toBe("tool_calls");
  });

  it("applies prepareStep tool selection and stopWhen", async () => {
    const model = createScriptedModelAdapter([{ content: "done" }]);
    let stopped = false;
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "noop",
            description: "noop",
            inputSchema: { type: "object", properties: {} },
            execute: async () => null,
          },
        ],
        prepareStep: () => ({ tools: [] }),
        stopWhen: () => {
          stopped = true;
          return true;
        },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls[0]?.tools).toHaveLength(0);
    expect(stopped).toBe(true);
  });

  it("emits message-scoped deltas and completion events", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([{ chunks: ["hel", "lo"] }]);
    const result = await createAgentRuntime({ model }).run(
      agent(),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const started = events.find((event) => event.type === "message.started");
    const completed = events.find((event) => event.type === "message.completed");
    const deltas = events.filter((event) => event.type === "text.delta");
    const stepEvents = events.filter((event) => event.type.startsWith("step."));
    expect(started?.type).toBe("message.started");
    expect(completed?.type).toBe("message.completed");
    if (started?.type === "message.started" && completed?.type === "message.completed") {
      expect(completed.messageId).toBe(started.messageId);
      for (const delta of deltas) {
        expect(delta.type === "text.delta" && delta.messageId).toBe(started.messageId);
      }
    }
    expect(stepEvents.length).toBeGreaterThanOrEqual(4);
  });

  it("drops internal limit events from the public stream", () => {
    expect(
      toPublicRunEvent({
        type: "run.paused",
        runId: "r1",
        turn: 1,
        reason: "token_limit",
        counters: {
          turns: 1,
          toolCalls: 0,
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          cachedInputTokens: 0,
          costUsd: 0,
        },
        internal: true,
      }),
    ).toBeUndefined();
  });

  it("maps image and file parts for the OpenAI adapter", async () => {
    let captured: Record<string, unknown> | undefined;
    const adapter = createOpenAICompatibleFetchAdapter({
      apiKey: "test",
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.generate({
      model: "gpt",
      systemInstructions: "system",
      messages: [
        {
          role: "user",
          content: "describe this",
          parts: [
            { type: "image", url: "https://example.com/a.png", mimeType: "image/png" },
            { type: "file", url: "https://example.com/b.pdf", mimeType: "application/pdf" },
          ],
        },
      ],
      tools: [],
    });
    const messages = captured?.messages as Array<{ content: unknown }>;
    const content = messages[1]?.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(Array.isArray(content)).toBe(true);
    expect(content.some((part) => part.type === "image_url" && part.image_url?.url.includes("a.png"))).toBe(true);
    expect(content.some((part) => part.type === "image_url" && part.image_url?.url.includes("b.pdf"))).toBe(true);
  });

  it("isolates thread-scoped memory", async () => {
    const memory = createInMemoryMemoryAdapter([
      {
        id: "t1-memory",
        threadId: "thread-1",
        principalId: "u1",
        content: "thread one",
        createdAtMs: 1,
      },
      {
        id: "t2-memory",
        threadId: "thread-2",
        principalId: "u1",
        content: "thread two",
        createdAtMs: 2,
      },
    ]);
    const rows = await memory.read({
      runId: "r1",
      threadId: "thread-1",
      identity: { principalId: "u1", grants: [] },
      queryText: "thread",
      scope: "thread",
    });
    expect(rows.map((row) => row.id)).toEqual(["t1-memory"]);
  });

  it("surfaces a Paused sub-agent result to the parent instead of misreporting Waiting", async () => {
    const child = agent({
      id: "paused-child",
      budget: { maxTotalTokens: 0, onExhausted: "pause" },
    });
    const delegate = createDelegationTool({
      name: "delegate_child",
      description: "delegate",
      targetAgent: child,
    });
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "d1", name: "delegate_child", arguments: { prompt: "work" } }] },
      { content: "child could not continue" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [delegate] }),
      { prompt: "delegate" },
    );
    expect(result.status).toBe("Completed");
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.content).toMatchObject({ status: "Paused" });
    }
  });

  it("resumes a Paused run from resumable state", async () => {
    const model = createScriptedModelAdapter([{ content: "finished after resume" }]);
    const runtime = createAgentRuntime({ model });
    const paused = await runtime.run(
      agent({ budget: { maxTotalTokens: 0, onExhausted: "pause" } }),
      { prompt: "go" },
    );
    expect(paused.status).toBe("Paused");
    if (paused.status !== "Paused") return;

    const resumed = await runtime.resume(
      agent({ budget: undefined }),
      paused.state,
    );
    expect(resumed.status).toBe("Completed");
    if (resumed.status === "Completed") expect(resumed.output).toBe("finished after resume");
  });

  it("marks Anthropic system/tools for prompt caching", async () => {
    let captured: Record<string, unknown> | undefined;
    const adapter = createAnthropicFetchAdapter({
      apiKey: "test",
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.generate({
      model: "claude",
      systemInstructions: "system",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          name: "lookup",
          description: "lookup",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      cache: true,
    });
    expect(Array.isArray(captured?.system)).toBe(true);
    const system = captured?.system as Array<{ cache_control?: unknown }>;
    expect(system[0]?.cache_control).toEqual({ type: "ephemeral" });
    const tools = captured?.tools as Array<{ cache_control?: unknown }>;
    expect(tools[0]?.cache_control).toEqual({ type: "ephemeral" });
  });


  it("returns a structured error when a tool output fails its schema", async () => {
    const tool: ToolDefinition = {
      name: "typed",
      description: "typed",
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
      execute: async () => ({ wrong: true }),
    };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "typed", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [tool] }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.isError).toBe(true);
      expect(toolMessage.content).toMatchObject({ error: "Invalid tool output" });
    }
  });

  it("times out a tool that ignores the abort signal", async () => {
    const events: RunEvent[] = [];
    const tool: ToolDefinition = {
      name: "slow",
      description: "slow",
      inputSchema: { type: "object", properties: {} },
      timeoutMs: 10,
      execute: () => new Promise(() => {}),
    };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "slow", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [tool] }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "tool.timed_out")).toBe(true);
  });

  it("runs a non-parallel-safe tool sequentially", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const makeTool = (name: string, parallelSafe: boolean): ToolDefinition => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      parallelSafe,
      execute: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return name;
      },
    });
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "a", name: "safe", arguments: {} },
          { callId: "b", name: "unsafe", arguments: {} },
        ],
      },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [makeTool("safe", true), makeTool("unsafe", false)],
        limits: { maxConcurrentTools: 2 },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(maxInFlight).toBe(1);
  });

  it("retries once on a context-overflow error with a smaller request", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { error: new Error("maximum context length exceeded") },
      { content: "recovered" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ retry: { maxAttempts: 2, baseDelayMs: 1 } }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "run.retried")).toBe(true);
  });

  it("runs onInput before building initial messages", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        hooks: {
          onInput: (input) => ({ ...input, prompt: "rewritten by hook" }),
        },
      }),
      { prompt: "original" },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls[0]?.messages[0]).toMatchObject({ role: "user", content: "rewritten by hook" });
  });
});
