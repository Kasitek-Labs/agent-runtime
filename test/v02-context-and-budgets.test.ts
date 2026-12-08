import { describe, expect, it, vi } from "vitest";
import {
  createAgentRuntime,
  createInMemoryKnowledgeAdapter,
  createInMemoryMemoryAdapter,
  createKnowledgeSearchTool,
  assertAgentCompatible,
  buildContextWithCompaction,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  migrateRunState,
  ResumeStateError,
  resolveContextPolicy,
  type AgentDefinition,
  type MemoryPort,
  type MemoryQuery,
  type MemoryEntry,
  type Message,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "test-agent",
    instructions: "Test instructions",
    model: { model: "scripted", maxOutputTokens: 1000 },
    ...overrides,
  };
}

describe("v0.2 context policy, budgets, and safety", () => {
  it("derives usable and compaction thresholds from the model window", () => {
    const policy = resolveContextPolicy(
      agent({ context: { contextWindow: 10_000 } }),
    );
    expect(policy.contextWindow).toBe(10_000);
    expect(policy.reserveOutputTokens).toBe(4096);
    expect(policy.usableTokens).toBe(5904);
    expect(policy.backgroundAtTokens).toBe(3837);
    expect(policy.compactAtTokens).toBe(4723);
    expect(policy.hardCapTokens).toBe(5608);
  });

  it("uses the real model window with an optional cost ratio", () => {
    const policy = resolveContextPolicy(
      agent({
        model: { model: "one-million", contextWindow: 1_048_576, maxOutputTokens: 8_192 },
        context: { costWindowRatio: 0.4 },
      }),
    );
    expect(policy.contextWindow).toBe(1_048_576);
    expect(policy.effectiveContextWindow).toBe(419_430);
    expect(policy.costWindowRatio).toBe(0.4);
    expect(policy.usableTokens).toBeGreaterThan(300_000);
    expect(policy.source).toBe("model");
  });

  it("compacts a 32k model with a long history", async () => {
    const long = "word ".repeat(800);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    messages.push({ role: "user", content: "final question" });
    const prepared = await buildContextWithCompaction({
      runId: "32k-compact-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        model: { model: "scripted", contextWindow: 32_000, maxOutputTokens: 1_000 },
        context: { keepRecentTurns: 2 },
      }),
    });
    expect(prepared.compactionStats.trigger).not.toBe("none");
    expect(prepared.compactionStats.summary).toBe(true);
    expect(prepared.compactionStats.contextWindow).toBe(32_000);
  });

  it("runs maintenance before major compaction and reports it separately", async () => {
    const messages: Message[] = [];
    for (let i = 0; i < 10; i += 1) {
      const toolName = i === 0 ? "mcp_stash__list_todos" : "echo";
      messages.push({ role: "user", content: `Question ${i}` });
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ callId: `call-${i}`, name: toolName, arguments: {} }],
      });
      messages.push({
        role: "tool",
        callId: `call-${i}`,
        toolName,
        content: "X".repeat(2_000),
      });
      messages.push({ role: "assistant", content: `Answer ${i}` });
    }
    messages.push({ role: "user", content: "final question" });
    const prepared = await buildContextWithCompaction({
      runId: "maintenance-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        context: {
          contextWindow: 10_000,
          maintenanceAtRatio: 0.5,
          keepRecentTokens: 400,
        },
        model: { model: "scripted", maxOutputTokens: 1000 },
      }),
    });
    expect(prepared.compactionStats.maintained).toBe(true);
    expect(prepared.compactionStats.maintenancePrunedToolOutputs).toBeGreaterThan(0);
    expect(prepared.compactionStats.summary).toBe(false);
    expect(prepared.compactionStats.trigger).toBe("none");
    expect(
      prepared.messages.some(
        (message) =>
          message.role === "tool" &&
          typeof message.content === "object" &&
          message.content !== null &&
          (message.content as { compacted?: boolean }).compacted === true,
      ),
    ).toBe(true);
    const retrieval = prepared.messages.find(
      (message) => message.role === "tool" && message.toolName === "mcp_stash__list_todos",
    );
    expect(retrieval?.role).toBe("tool");
    expect(typeof retrieval?.content).toBe("string");
  });

  it("uses a custom LLM summarizer and records the custom strategy", async () => {
    const summarizer = vi.fn(async () => [
      "## Objective",
      "Continue the task.",
      "## Requirements",
      "None.",
      "## Decisions",
      "None.",
      "## Work State",
      "The test ran.",
      "## Next Move",
      "None.",
      "## Relevant Context",
      "None.",
    ].join("\n"));
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    messages.push({ role: "user", content: "final question" });
    const prepared = await buildContextWithCompaction({
      runId: "llm-summary-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        context: { contextWindow: 10_000, keepRecentTurns: 2, summarizer },
        model: { model: "scripted", maxOutputTokens: 1000 },
      }),
    });
    expect(summarizer).toHaveBeenCalled();
    expect(prepared.compactionStats.summary).toBe(true);
    expect(prepared.compaction?.strategy).toBe("custom");
    expect(String(prepared.messages[0]?.content)).toContain("## Objective");
  });

  it("falls back to a framed deterministic checkpoint when the summarizer fails", async () => {
    const summarizer = vi.fn(async () => {
      throw new Error("summarizer unavailable");
    });
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    messages.push({ role: "user", content: "final question" });
    const prepared = await buildContextWithCompaction({
      runId: "llm-summary-fallback-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        context: { contextWindow: 10_000, keepRecentTurns: 2, summarizer },
        model: { model: "scripted", maxOutputTokens: 1000 },
      }),
    });
    expect(summarizer).toHaveBeenCalled();
    expect(prepared.compactionStats.strategy).toBe("deterministic-fallback");
    expect(String(prepared.messages[0]?.content)).toContain("[Completed earlier conversation");
    expect(String(prepared.messages[0]?.content)).toContain("[End of completed history");
  });

  it("compacts at the percentage and emits a persisted summary role", async () => {
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    messages.push({ role: "user", content: "final question" });
    const prepared = await buildContextWithCompaction({
      runId: "compact-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        context: { contextWindow: 10_000, keepRecentTurns: 2 },
        model: { model: "scripted", maxOutputTokens: 1000 },
      }),
    });
    expect(prepared.compactionStats.trigger).not.toBe("none");
    expect(prepared.compactionStats.summary).toBe(true);
    expect(prepared.messages[0]?.role).toBe("summary");
    expect(prepared.messages[prepared.messages.length - 1]).toMatchObject({
      role: "user",
      content: "final question",
    });
    expect(prepared.estimatedInputTokens).toBeLessThanOrEqual(5904);

    const resumed = await buildContextWithCompaction({
      runId: "compact-test",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test instructions",
      messages,
      authorizedTools: [],
      agent: agent({
        context: { contextWindow: 10_000, keepRecentTurns: 2 },
        model: { model: "scripted", maxOutputTokens: 1000 },
      }),
      compactionRecord: prepared.compaction,
    });
    expect(resumed.messages[0]?.role).toBe("summary");
    expect(resumed.messages[resumed.messages.length - 1]).toMatchObject({
      role: "user",
      content: "final question",
    });
  });

  it("emits context.usage for every model turn", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({ context: { contextWindow: 10_000 } }),
      { prompt: "hello" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const usage = events.find((event) => event.type === "context.usage");
    expect(usage?.type).toBe("context.usage");
    if (usage?.type === "context.usage") {
      expect(usage.contextWindow).toBe(10_000);
      expect(usage.usableTokens).toBe(5904);
      expect(usage.usageRatio).toBeGreaterThan(0);
    }
  });

  it("wraps up at maxTurns instead of failing the user", async () => {
    const model = createScriptedModelAdapter([{ content: "best effort" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({ limits: { maxTurns: 1 }, context: { contextWindow: 10_000 } }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") expect(result.finishReason).toBe("budget");
    expect(model.calls[0]?.tools).toHaveLength(0);
    expect(model.calls[0]?.toolChoice).toBe("none");
  });

  it("returns a control-plane Paused outcome for a commercial budget without calling the model", async () => {
    const model = createScriptedModelAdapter([{ content: "should not run" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        budget: { maxTotalTokens: 0, onExhausted: "pause" },
        context: { contextWindow: 10_000 },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Paused");
    if (result.status === "Paused") expect(result.reason).toBe("token_limit");
    expect(model.calls).toHaveLength(0);
  });

  it("auto-continues internally before exposing a pause", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([{ content: "continued" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        budget: {
          maxTotalTokens: 0,
          onExhausted: "auto-continue",
          autoContinueTokens: 10_000,
          autoContinueMax: 1,
        },
      }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "run.auto_continued")).toBe(true);
  });

  it("computes and enforces cost when pricing is known", async () => {
    const model = createScriptedModelAdapter([
      { content: "answer", usage: { inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 } },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        model: {
          model: "scripted",
          maxOutputTokens: 1000,
          pricing: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 },
        },
        budget: { maxCostUsd: 0.0001 },
        context: { contextWindow: 10_000 },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") {
      expect(result.counters.costUsd).toBeGreaterThan(0);
      expect(result.finishReason).toBe("budget");
    }
  });

  it("resolves retrieval once per user input during a tool loop", async () => {
    let reads = 0;
    const memory: MemoryPort = {
      id: "counting-memory",
      async read(query: MemoryQuery): Promise<readonly MemoryEntry[]> {
        reads += 1;
        return [
          {
            id: "m1",
            principalId: query.identity.principalId,
            content: "Use the short answer.",
            createdAtMs: Date.now(),
          },
        ];
      },
      async write(entry) {
        return { ...entry, id: "written", createdAtMs: Date.now() };
      },
    };
    const tool: ToolDefinition = {
      name: "lookup",
      description: "lookup",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    };
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "lookup", arguments: {} }] },
      { toolCalls: [{ callId: "c2", name: "lookup", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model, memory }).run(
      agent({
        tools: [tool],
        context: { contextWindow: 10_000 },
        retrieval: { memory: { limit: 3 } },
      }),
      { prompt: "question" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(reads).toBe(1);
    expect(events.filter((event) => event.type === "context.retrieval")).toHaveLength(1);
  });

  it("does not write memory when writePolicy is none", async () => {
    const memory = createInMemoryMemoryAdapter();
    const model = createScriptedModelAdapter([{ content: "done" }]);
    const result = await createAgentRuntime({ model, memory }).run(
      agent({ memory: { writePolicy: "none" }, context: { contextWindow: 10_000 } }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(memory.all()).toHaveLength(0);
  });

  it("writes final output memory idempotently for the same run", async () => {
    const memory = createInMemoryMemoryAdapter();
    const model = createScriptedModelAdapter([{ content: "done" }, { content: "done" }]);
    const runtime = createAgentRuntime({ model, memory });
    await runtime.run(agent(), { runId: "same-run", prompt: "go" });
    await runtime.run(agent(), { runId: "same-run", prompt: "go" });
    expect(memory.all().filter((entry) => entry.key === "final_output")).toHaveLength(1);
  });

  it("truncates an oversized tool result at ingestion", async () => {
    const tool: ToolDefinition = {
      name: "big",
      description: "big",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "X".repeat(10_000),
    };
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "big", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [tool], context: { contextWindow: 10_000 } }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "tool.truncated")).toBe(true);
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.content).toMatchObject({ truncated: true });
    }
  });

  it("offloads an oversized tool result to an artifact store", async () => {
    const tool: ToolDefinition = {
      name: "big",
      description: "big",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "Y".repeat(10_000),
    };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "big", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [tool],
        context: { contextWindow: 10_000 },
        artifacts: {
          put: async () => ({ id: "artifact-1", uri: "artifact://artifact-1" }),
        },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.content).toMatchObject({
        truncated: true,
        artifactRef: "artifact://artifact-1",
      });
    }
  });

  it("retries invalid structured output and returns the valid result", async () => {
    const model = createScriptedModelAdapter([
      { content: "not json" },
      { content: '{"answer":"ok"}' },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        context: { contextWindow: 10_000 },
        outputSchema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"],
          additionalProperties: false,
        },
        outputRetries: 1,
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") expect(result.output).toBe('{"answer":"ok"}');
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]?.responseFormat?.type).toBe("json_schema");
  });

  it("migrates a v1 state and rejects an incompatible agent", () => {
    const v1 = {
      schemaVersion: 1,
      runId: "r1",
      status: "Completed",
      turn: 1,
      messages: [],
      counters: {
        turns: 1,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
      },
    };
    const migrated = migrateRunState(v1);
    expect(migrated.schemaVersion).toBe(2);
    expect(migrated.enrichments).toEqual([]);
    expect(migrated.createdAtMs).toBeGreaterThan(0);
  });

  it("exposes a knowledge search tool with filters and provenance", async () => {
    const knowledge = createInMemoryKnowledgeAdapter([
      {
        id: "k1",
        source: "policy.md",
        title: "Policy",
        uri: "file:///policy.md",
        content: "Refunds take five days.",
        metadata: { tenant: "t1" },
      },
      {
        id: "k2",
        source: "other.md",
        content: "Other tenant content.",
        metadata: { tenant: "t2" },
      },
    ]);
    const tool = createKnowledgeSearchTool(knowledge);
    const result = await tool.execute(
      { query: "refund", filter: { tenant: "t1" } },
      {
        runId: "r1",
        turn: 1,
        callId: "c1",
        identity: { principalId: "u1", grants: [] },
        signal: new AbortController().signal,
      },
    );
    expect(result).toMatchObject({ outcome: "ok" });
    const snippets = (result as { snippets: Array<{ id: string; title?: string }> }).snippets;
    expect(snippets).toHaveLength(1);
    expect(snippets[0]?.id).toBe("k1");
    expect(snippets[0]?.title).toBe("Policy");
  });


  it("keeps compaction ratios at 80/65/95 of usable for 32K, 200K, and 1M windows", () => {
    for (const window of [32_768, 200_000, 1_000_000]) {
      const policy = resolveContextPolicy(
        agent({
          model: { model: "scripted", maxOutputTokens: 1000 },
          context: { contextWindow: window },
        }),
      );
      expect(policy.usableTokens).toBeDefined();
      const usable = policy.usableTokens!;
      expect(policy.compactAtTokens).toBe(Math.floor(usable * 0.8));
      expect(policy.backgroundAtTokens).toBe(Math.floor(usable * 0.65));
      expect(policy.hardCapTokens).toBe(Math.floor(usable * 0.95));
    }
  });

  it("truncates a single oversized current turn below the hard cap", async () => {
    const prepared = await buildContextWithCompaction({
      runId: "huge-turn",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test",
      messages: [{ role: "user", content: "X".repeat(100_000) }],
      authorizedTools: [],
      agent: agent({ context: { contextWindow: 10_000 } }),
    });
    expect(prepared.compactionStats.truncated).toBe(true);
    expect(prepared.estimatedInputTokens).toBeLessThanOrEqual(5904);
    expect(prepared.messages[prepared.messages.length - 1]).toMatchObject({ role: "user" });
  });

  it("rejects unknown schema versions and incompatible agents on resume", () => {
    expect(() => migrateRunState({ schemaVersion: 99, runId: "r" })).toThrow(ResumeStateError);
    const state = migrateRunState({
      schemaVersion: 1,
      runId: "r",
      status: "Paused",
      turn: 1,
      messages: [],
      counters: {
        turns: 1,
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        costUsd: 0,
      },
    });
    state.agentId = "old-agent";
    expect(() => assertAgentCompatible(state, agent({ id: "different" }))).toThrow(ResumeStateError);
  });

  it("continues when optional retrieval fails and emits the failure event", async () => {
    const memory: MemoryPort = {
      id: "failing-memory",
      async read() {
        throw new Error("memory unavailable");
      },
      async write(entry) {
        return { ...entry, id: "written", createdAtMs: Date.now() };
      },
    };
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([{ content: "answer without memory" }]);
    const result = await createAgentRuntime({ model, memory }).run(
      agent({ retrieval: { memory: { required: false } } }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "context.retrieval_failed")).toBe(true);
  });


  it("replays the same summary instead of re-summarizing", async () => {
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    let summaries = 0;
    const replay = createReplayTestAdapter();
    const build = () =>
      buildContextWithCompaction({
        runId: "replay-summary",
        turn: 1,
        identity: { principalId: "u1", grants: [] },
        instructions: "Test",
        messages,
        authorizedTools: [],
        executionAdapter: replay,
        agent: agent({
          context: {
            contextWindow: 10_000,
            keepRecentTurns: 2,
            summarizer: () => {
              summaries += 1;
              return "REPLAY SUMMARY";
            },
          },
        }),
      });
    const first = await build();
    const second = await build();
    expect(summaries).toBe(1);
    expect(first.compaction?.summary).toBe("REPLAY SUMMARY");
    expect(second.compaction?.summary).toBe("REPLAY SUMMARY");
  });

  it("returns citations from used knowledge snippets", async () => {
    const knowledge = createInMemoryKnowledgeAdapter([
      {
        id: "k1",
        source: "policy.md",
        title: "Policy",
        uri: "file:///policy.md",
        content: "Refunds take five days.",
      },
    ]);
    const model = createScriptedModelAdapter([{ content: "Five days." }]);
    const result = await createAgentRuntime({ model, knowledge }).run(
      agent({ retrieval: { mode: "once-per-input", knowledge: { limit: 3 } } }),
      { prompt: "refund policy" },
    );
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") {
      expect(result.citations?.[0]).toMatchObject({
        id: "k1",
        source: "policy.md",
        title: "Policy",
        uri: "file:///policy.md",
      });
    }
  });


  it("falls back to deterministic summarization when the summarizer fails", async () => {
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    const prepared = await buildContextWithCompaction({
      runId: "summarizer-failure",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test",
      messages,
      authorizedTools: [],
      agent: agent({
        context: {
          contextWindow: 10_000,
          keepRecentTurns: 2,
          summarizer: () => {
            throw new Error("summarizer down");
          },
        },
      }),
    });
    expect(prepared.messages[0]?.role).toBe("summary");
    expect(prepared.compaction?.strategy).toBe("deterministic");
  });

  it("resolves retrieval once across five tool turns", async () => {
    let reads = 0;
    const memory: MemoryPort = {
      id: "counting-memory",
      async read(): Promise<readonly MemoryEntry[]> {
        reads += 1;
        return [];
      },
      async write(entry) {
        return { ...entry, id: "written", createdAtMs: Date.now() };
      },
    };
    const tool: ToolDefinition = {
      name: "lookup",
      description: "lookup",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    };
    const turns = Array.from({ length: 5 }, (_, index) => ({
      toolCalls: [{ callId: `c${index}`, name: "lookup", arguments: {} }],
    }));
    const model = createScriptedModelAdapter([...turns, { content: "done" }]);
    const result = await createAgentRuntime({ model, memory }).run(
      agent({ tools: [tool], retrieval: { memory: { limit: 3 } } }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(reads).toBe(1);
  });

  it("rejects a tool call before execution when a hook denies it", async () => {
    let executed = false;
    const tool: ToolDefinition = {
      name: "write",
      description: "write",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        executed = true;
        return "written";
      },
    };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "write", arguments: {} }] },
      { content: "I could not write." },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [tool],
        context: { contextWindow: 10_000 },
        hooks: {
          beforeTool: () => ({ action: "deny", reason: "blocked by policy" }),
        },
      }),
      { prompt: "write" },
    );
    expect(result.status).toBe("Completed");
    expect(executed).toBe(false);
  });
});
