import { describe, expect, it } from "vitest";
import {
  OpenAICompatibleFetchAdapter,
  RetryableOperationError,
  TerminalRunError,
} from "../src/index.js";

describe("OpenAICompatibleFetchAdapter", () => {
  it("parses non-streaming tool calls and usage cleanly", async () => {
    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      baseUrl: "https://example.invalid/v1",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_abc",
                      type: "function",
                      function: { name: "lookup_menu", arguments: '{"partySize":8}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res = await adapter.generate({
      model: "gpt-test",
      systemInstructions: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });

    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([
      { callId: "call_abc", name: "lookup_menu", arguments: { partySize: 8 } },
    ]);
    expect(res.usage.totalTokens).toBe(42);
  });

  it("streams SSE text deltas and fragmented tool call arguments", async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping","arguments":"{\\"x\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload.slice(0, 75)));
        controller.enqueue(encoder.encode(ssePayload.slice(75)));
        controller.close();
      },
    });

    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });

    const deltas: string[] = [];
    const res = await adapter.generate(
      {
        model: "gpt-test",
        systemInstructions: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      },
      { onDelta: (d) => deltas.push(d.delta) },
    );

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(res.content).toBe("Hello world");
    expect(res.toolCalls).toEqual([{ callId: "call_1", name: "ping", arguments: { x: 1 } }]);
    expect(res.usage.totalTokens).toBe(15);
  });

  it("extracts DSML tool calls returned as assistant content", async () => {
    const zeroWidth = "\u200B";
    const bar = "\uFF5C";
    const content = [
      `<${zeroWidth}${bar}DSML${bar}calls>`,
      `<${zeroWidth}${bar}DSML${bar}invoke name="search_tools">`,
      `<${zeroWidth}${bar}DSML${bar}parameter name="query" string="true">archive_item<${zeroWidth}/${bar}DSML${bar}parameter>`,
      `<${zeroWidth}/${bar}DSML${bar}invoke>`,
      `<${zeroWidth}/${bar}DSML${bar}calls>`,
    ].join("\n");
    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res = await adapter.generate({
      model: "nemotron-test",
      systemInstructions: "sys",
      messages: [{ role: "user", content: "delete the test item" }],
      tools: [],
    });

    expect(res.content).toBe("");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({
      name: "search_tools",
      arguments: { query: "archive_item" },
    });
  });

  it("maps 429/5xx to RetryableOperationError and 401 to TerminalRunError", async () => {
    const retryAdapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });
    await expect(
      retryAdapter.generate({
        model: "m",
        systemInstructions: "s",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow(RetryableOperationError);

    const authAdapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-bad",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    await expect(
      authAdapter.generate({
        model: "m",
        systemInstructions: "s",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow(TerminalRunError);
  });
});
