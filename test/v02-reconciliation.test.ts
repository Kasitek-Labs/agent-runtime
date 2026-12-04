import { describe, expect, it } from "vitest";
import {
  buildContextWithCompaction,
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createGoogleGeminiFetchAdapter,
  createInMemoryKnowledgeAdapter,
  createKnowledgeSearchTool,
  createOpenAIResponsesFetchAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  resolveContextEnrichment,
  type AgentDefinition,
  type MemoryPort,
  type MemoryQuery,
  type Message,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "reconcile-agent",
    instructions: "Test",
    model: { model: "scripted", maxOutputTokens: 1000 },
    context: { contextWindow: 10_000 },
    ...overrides,
  };
}

describe("v0.2 reconciliation evidence", () => {
  it("enforces tenant filters before knowledge reaches the agent", async () => {
    const knowledge = createInMemoryKnowledgeAdapter([
      {
        id: "tenant-a",
        source: "a.md",
        content: "Tenant A refund policy.",
        metadata: { tenant: "tenant-a" },
      },
      {
        id: "tenant-b",
        source: "b.md",
        content: "Tenant B secret refund policy.",
        metadata: { tenant: "tenant-b" },
      },
    ]);
    const search = createKnowledgeSearchTool(knowledge);
    const result = await search.execute(
      { query: "refund", filter: { tenant: "tenant-a" } },
      {
        runId: "r1",
        turn: 1,
        callId: "c1",
        identity: { tenantId: "tenant-a", principalId: "u1", grants: [] },
        signal: new AbortController().signal,
      },
    );
    const snippets = (result as { snippets: Array<{ id: string }> }).snippets;
    expect(snippets.map((snippet) => snippet.id)).toEqual(["tenant-a"]);
    expect(JSON.stringify(result)).not.toContain("tenant-b");
  });

  it("replays the same enrichment snapshot instead of re-reading memory", async () => {
    let reads = 0;
    const memory: MemoryPort = {
      id: "replay-memory",
      async read(query: MemoryQuery) {
        reads += 1;
        return [
          {
            id: "m1",
            principalId: query.identity.principalId,
            content: "Remember the replay snapshot.",
            createdAtMs: 1,
          },
        ];
      },
      async write(entry) {
        return { ...entry, id: "written", createdAtMs: Date.now() };
      },
    };
    const replay = createReplayTestAdapter();
    const resolve = () =>
      replay.executeStep(
        {
          opId: "retrieval:msg-1:hash",
          runId: "r1",
          turn: 1,
          kind: "retrieval",
        },
        () =>
          resolveContextEnrichment({
            runId: "r1",
            identity: { principalId: "u1", grants: [] },
            queryText: "hello",
            forMessageId: "msg-1",
            memory,
          }),
      );
    const first = await resolve();
    const second = await resolve();
    expect(reads).toBe(1);
    expect(second).toEqual(first);
    expect(replay.replayedOpIds).toContain("retrieval:msg-1:hash");
  });

  it("preserves the latest user message through hard compaction", async () => {
    const long = "word ".repeat(300);
    const messages: Message[] = [];
    for (let i = 0; i < 20; i += 1) {
      messages.push({ role: "user", content: `Question ${i}: ${long}` });
      messages.push({ role: "assistant", content: `Answer ${i}: ${long}` });
    }
    messages.push({ role: "user", content: "LATEST QUESTION" });
    const prepared = await buildContextWithCompaction({
      runId: "latest-user",
      identity: { principalId: "u1", grants: [] },
      instructions: "Test",
      messages,
      authorizedTools: [],
      agent: agent({ context: { contextWindow: 10_000, keepRecentTurns: 2 } }),
    });
    const last = prepared.messages[prepared.messages.length - 1];
    expect(last).toMatchObject({ role: "user", content: "LATEST QUESTION" });
    expect(prepared.estimatedInputTokens).toBeLessThanOrEqual(5904);
  });

  it("truncates a full 10 MB tool result at ingestion", async () => {
    const tool: ToolDefinition = {
      name: "huge",
      description: "huge",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "X".repeat(10_000_000),
    };
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "huge", arguments: {} }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [tool] }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(events.some((event) => event.type === "tool.truncated")).toBe(true);
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === "tool");
    expect(toolMessage?.role).toBe("tool");
    if (toolMessage?.role === "tool") {
      expect(toolMessage.content).toMatchObject({
        truncated: true,
        originalLength: 10_000_000,
      });
      expect(JSON.stringify(toolMessage.content).length).toBeLessThan(100_000);
    }
  });

  it("maps image/file parts into OpenAI Responses input", async () => {
    let captured: Record<string, unknown> | undefined;
    const adapter = createOpenAIResponsesFetchAdapter({
      apiKey: "test",
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            output_text: "ok",
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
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
          content: "describe",
          parts: [
            { type: "image", url: "https://example.com/a.png" },
            { type: "file", url: "https://example.com/b.pdf" },
          ],
        },
      ],
      tools: [],
    });
    const input = captured?.input as Array<{ content: Array<{ type: string; image_url?: string }> }>;
    expect(input[0]?.content.some((part) => part.type === "input_image" && part.image_url?.includes("a.png"))).toBe(true);
    expect(input[0]?.content.some((part) => part.type === "input_image" && part.image_url?.includes("b.pdf"))).toBe(true);
  });

  it("maps image/file parts into Anthropic content blocks", async () => {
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
      messages: [
        {
          role: "user",
          content: "describe",
          parts: [{ type: "image", url: "https://example.com/a.png" }],
        },
      ],
      tools: [],
    });
    const messages = captured?.messages as Array<{
      content: Array<{ type: string; source?: { url?: string } }>;
    }>;
    expect(
      messages[0]?.content.some(
        (part) => part.type === "image" && part.source?.url?.includes("a.png"),
      ),
    ).toBe(true);
  });

  it("maps image/file parts into Gemini fileData parts", async () => {
    let captured: Record<string, unknown> | undefined;
    const adapter = createGoogleGeminiFetchAdapter({
      apiKey: "test",
      fetchImpl: async (_url, init) => {
        captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.generate({
      model: "gemini",
      systemInstructions: "system",
      messages: [
        {
          role: "user",
          content: "describe",
          parts: [{ type: "file", url: "https://example.com/a.pdf", mimeType: "application/pdf" }],
        },
      ],
      tools: [],
    });
    const contents = captured?.contents as Array<{
      parts: Array<{ fileData?: { fileUri?: string; mimeType?: string } }>;
    }>;
    expect(
      contents[0]?.parts.some(
        (part) =>
          part.fileData?.fileUri?.includes("a.pdf") &&
          part.fileData.mimeType === "application/pdf",
      ),
    ).toBe(true);
  });
});
