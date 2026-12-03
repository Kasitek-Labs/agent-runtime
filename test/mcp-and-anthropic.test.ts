import { describe, expect, it } from "vitest";
import {
  RetryableOperationError,
  TerminalRunError,
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createMcpToolAdapter,
  createScriptedModelAdapter,
} from "../src/index.js";

describe("McpToolAdapter and AnthropicFetchAdapter", () => {
  it("loads MCP tools via JSON-RPC HTTP and enforces PolicyEngine grants and validation", async () => {
    const rpcLog: Array<{ method: string; params: unknown }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { method: string; params: unknown; id: number };
      rpcLog.push({ method: req.method, params: req.params });

      if (req.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: [
                {
                  name: "search_docs",
                  description: "Search docs",
                  inputSchema: {
                    type: "object",
                    required: ["query"],
                    properties: { query: { type: "string", minLength: 1 } },
                  },
                },
                {
                  name: "admin_reset",
                  description: "Admin only",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: { content: { matches: ["ADR-0001"] }, isError: false },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const mcp = createMcpToolAdapter({
      serverUrl: "https://mcp.local/rpc",
      fetchImpl: mockFetch,
      toolPrefix: "mcp_",
      requiredGrants: (name) => (name === "admin_reset" ? ["admin:all"] : ["docs:read"]),
    });

    const mcpTools = await mcp.loadTools();
    expect(mcpTools.map((t) => t.name)).toEqual(["mcp_search_docs", "mcp_admin_reset"]);

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "mcp_search_docs", arguments: { query: "boundaries" } }] },
      { toolCalls: [{ callId: "c2", name: "mcp_admin_reset", arguments: {} }] },
      { content: "Found ADR-0001; admin reset denied." },
    ]);

    const runtime = createAgentRuntime({
      model,
      defaultIdentity: { principalId: "dev-1", grants: ["docs:read"] },
    });

    const outcome = await runtime.run(
      {
        id: "mcp-agent",
        instructions: "Use MCP tools",
        model: { model: "scripted" },
        tools: mcpTools,
      },
      { prompt: "Search boundaries and reset" },
    );

    expect(outcome.status).toBe("Completed");
    // Only authorized search_docs reached the MCP transport; admin_reset was blocked by PolicyEngine
    expect(rpcLog.filter((r) => r.method === "tools/call")).toHaveLength(1);
  });

  it("handles Anthropic Messages non-streaming, streaming SSE with tool_use, and HTTP errors", async () => {
    // 1. Non-streaming response
    const adapter1 = createAnthropicFetchAdapter({
      apiKey: "ant-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            content: [
              { type: "text", text: "Checking weather." },
              { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Cape Town" } },
            ],
            stop_reason: "tool_use",
            usage: { input_tokens: 20, output_tokens: 15, cache_read_input_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res1 = await adapter1.generate({
      model: "claude-sonnet-4-5",
      systemInstructions: "Sys",
      messages: [{ role: "user", content: "Weather?" }],
      tools: [],
    });
    expect(res1.finishReason).toBe("tool_calls");
    expect(res1.toolCalls[0]).toEqual({
      callId: "toolu_1",
      name: "get_weather",
      arguments: { city: "Cape Town" },
    });
    expect(res1.usage.cachedInputTokens).toBe(12);

    // 2. Streaming SSE response
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const events = [
          'data: {"type":"message_start","message":{"usage":{"input_tokens":30,"cache_read_input_tokens":20}}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Sun"}}\n\n',
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ny!"}}\n\n',
          'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_2","name":"log"}}\n\n',
          'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"ok\\":tr"}}\n\n',
          'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"ue}"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":18}}\n\n',
        ];
        for (const ev of events) controller.enqueue(encoder.encode(ev));
        controller.close();
      },
    });

    const adapter2 = createAnthropicFetchAdapter({
      apiKey: "ant-test",
      fetchImpl: async () => new Response(sseBody, { status: 200 }),
    });
    const deltas: string[] = [];
    const res2 = await adapter2.generate(
      {
        model: "claude-sonnet-4-5",
        systemInstructions: "Sys",
        messages: [{ role: "user", content: "Hi" }],
        tools: [],
      },
      { onDelta: (d) => deltas.push(d.delta) },
    );
    expect(deltas).toEqual(["Sun", "ny!"]);
    expect(res2.content).toBe("Sunny!");
    expect(res2.toolCalls[0]?.arguments).toEqual({ ok: true });
    expect(res2.usage).toEqual({
      inputTokens: 30,
      outputTokens: 18,
      totalTokens: 48,
      cachedInputTokens: 20,
    });

    // 3. Error mapping
    const rateLimited = createAnthropicFetchAdapter({
      apiKey: "ant-test",
      fetchImpl: async () => new Response("rate limit", { status: 429 }),
    });
    await expect(
      rateLimited.generate({ model: "m", systemInstructions: "s", messages: [], tools: [] }),
    ).rejects.toBeInstanceOf(RetryableOperationError);

    const badReq = createAnthropicFetchAdapter({
      apiKey: "ant-test",
      fetchImpl: async () => new Response("bad", { status: 400 }),
    });
    await expect(
      badReq.generate({ model: "m", systemInstructions: "s", messages: [], tools: [] }),
    ).rejects.toBeInstanceOf(TerminalRunError);
  });
});
