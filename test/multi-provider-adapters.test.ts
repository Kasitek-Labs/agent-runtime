import { describe, expect, it } from "vitest";
import {
  BUILTIN_MODEL_PROVIDERS,
  RetryableOperationError,
  TerminalRunError,
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createDelegationTool,
  createGoogleGeminiFetchAdapter,
  createMultiProviderModelAdapter,
  createOpenAICompatibleFetchAdapter,
  createOpenAIResponsesFetchAdapter,
  createProviderModelAdapter,
  listModelProviderPresets,
  type AgentDefinition,
} from "../src/index.js";

describe("Multi-provider model adapters, presets, quirks, and routing", () => {
  it("supports OpenAI-compatible quirk flags (Ollama no-key, stream_options off, max_completion_tokens, custom auth, SSE errors)", async () => {
    let seenUrl = "";
    let seenHeaders: HeadersInit | undefined;
    let seenBody: Record<string, unknown> = {};

    const adapter = createOpenAICompatibleFetchAdapter({
      apiKeyOptional: true,
      baseUrl: "http://127.0.0.1:11434/v1",
      includeUsageInStream: false,
      maxTokensField: "max_completion_tokens",
      queryParams: { "api-version": "2025-01-01" },
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = init?.headers;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "local-ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await adapter.generate({
      model: "qwen2.5-coder",
      systemInstructions: "Sys",
      messages: [{ role: "user", content: "Hi" }],
      tools: [],
      maxOutputTokens: 256,
    });

    expect(res.content).toBe("local-ok");
    expect(seenUrl).toBe("http://127.0.0.1:11434/v1/chat/completions?api-version=2025-01-01");
    expect((seenHeaders as Record<string, string>).authorization).toBeUndefined();
    expect(seenBody.max_completion_tokens).toBe(256);
    expect(seenBody.max_tokens).toBeUndefined();

    // Mid-stream 200 OK SSE error chunk from OpenRouter/gateway maps cleanly
    const encoder = new TextEncoder();
    const errStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"error":{"code":429,"message":"Upstream overloaded"}}\n\n'));
        c.close();
      },
    });
    const sseErrAdapter = createOpenAICompatibleFetchAdapter({
      apiKey: "sk-or-test",
      baseUrl: "https://openrouter.ai/api/v1",
      fetchImpl: async () => new Response(errStream, { status: 200 }),
    });
    await expect(
      sseErrAdapter.generate(
        { model: "openai/gpt-4o-mini", systemInstructions: "s", messages: [], tools: [] },
        { onDelta: () => {} },
      ),
    ).rejects.toBeInstanceOf(RetryableOperationError);
  });

  it("handles OpenAI Responses API non-streaming and streaming SSE tool calls", async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(c) {
        const events = [
          'data: {"type":"response.output_text.delta","delta":"Checking "}\n\n',
          'data: {"type":"response.output_text.delta","delta":"now."}\n\n',
          'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"fc_1","name":"lookup","arguments":""}}\n\n',
          'data: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"q\\":\\"x\\"}"}\n\n',
          'data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Checking now."}]},{"type":"function_call","call_id":"fc_1","name":"lookup","arguments":"{\\"q\\":\\"x\\"}"}],"usage":{"input_tokens":12,"output_tokens":8,"total_tokens":20,"input_tokens_details":{"cached_tokens":6}}}}\n\n',
        ];
        for (const ev of events) c.enqueue(encoder.encode(ev));
        c.close();
      },
    });

    const adapter = createOpenAIResponsesFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () => new Response(sseBody, { status: 200 }),
    });

    const deltas: string[] = [];
    const res = await adapter.generate(
      {
        model: "gpt-4.1",
        systemInstructions: "Sys",
        messages: [
          { role: "user", content: "Run lookup" },
          { role: "assistant", content: "", toolCalls: [{ callId: "fc_0", name: "prev", arguments: {} }] },
          { role: "tool", callId: "fc_0", toolName: "prev", content: { ok: true } },
        ],
        tools: [{ name: "lookup", description: "Lookup", inputSchema: { type: "object", properties: {} } }],
      },
      { onDelta: (d) => deltas.push(d.delta) },
    );

    expect(deltas).toEqual(["Checking ", "now."]);
    expect(res.content).toBe("Checking now.");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([{ callId: "fc_1", name: "lookup", arguments: { q: "x" } }]);
    expect(res.usage.cachedInputTokens).toBe(6);
  });

  it("handles Google Gemini non-streaming, streaming SSE functionCall, and Anthropic SSE error events", async () => {
    let seenUrl = "";
    const encoder = new TextEncoder();
    const geminiStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          encoder.encode(
            'data: {"candidates":[{"content":{"parts":[{"text":"Let me check. "}]}}]}\n\n',
          ),
        );
        c.enqueue(
          encoder.encode(
            'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"g1","name":"get_price","args":{"sku":"A1"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":10,"totalTokenCount":35,"cachedContentTokenCount":15}}\n\n',
          ),
        );
        c.close();
      },
    });

    const gemini = createGoogleGeminiFetchAdapter({
      apiKey: "goog-key",
      fetchImpl: async (url) => {
        seenUrl = String(url);
        return new Response(geminiStream, { status: 200 });
      },
    });

    const deltas: string[] = [];
    const gRes = await gemini.generate(
      {
        model: "gemini-2.5-flash",
        systemInstructions: "Sys",
        messages: [{ role: "user", content: "Price of A1?" }],
        tools: [{ name: "get_price", description: "Get price", inputSchema: { type: "object", properties: {} } }],
      },
      { onDelta: (d) => deltas.push(d.delta) },
    );

    expect(seenUrl).toContain("/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    expect(deltas).toEqual(["Let me check. "]);
    expect(gRes.finishReason).toBe("tool_calls");
    expect(gRes.toolCalls).toEqual([{ callId: "g1", name: "get_price", arguments: { sku: "A1" } }]);
    expect(gRes.usage.cachedInputTokens).toBe(15);

    // Anthropic mid-stream error mapping
    const antErrStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"type":"error","error":{"type":"overloaded_error","message":"Busy"}}\n\n'));
        c.close();
      },
    });
    const ant = createAnthropicFetchAdapter({
      apiKey: "ant-key",
      fetchImpl: async () => new Response(antErrStream, { status: 200 }),
    });
    await expect(
      ant.generate({ model: "claude-sonnet-4-5", systemInstructions: "s", messages: [], tools: [] }, { onDelta: () => {} }),
    ).rejects.toBeInstanceOf(RetryableOperationError);
  });

  it("provides 25+ built-in presets and routes multi-provider runs and cross-provider child delegation", async () => {
    expect(listModelProviderPresets().length).toBeGreaterThanOrEqual(25);
    expect(BUILTIN_MODEL_PROVIDERS.openrouter).toBeDefined();
    expect(BUILTIN_MODEL_PROVIDERS.opencode).toBeDefined();
    expect(BUILTIN_MODEL_PROVIDERS.deepseek).toBeDefined();
    expect(BUILTIN_MODEL_PROVIDERS.google).toBeDefined();
    expect(BUILTIN_MODEL_PROVIDERS.anthropic).toBeDefined();

    const encoder = new TextEncoder();
    const sse = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const line of chunks) c.enqueue(encoder.encode(`data: ${line}\n\n`));
          c.close();
        },
      });

    const hits: Array<{ url: string; model: string }> = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const modelName = String(body.model ?? "");
      hits.push({ url: u, model: modelName });

      if (u.includes("api.anthropic.com")) {
        const messages = body.messages as Array<{ role: string; content: unknown }>;
        const hasToolResult = messages.some(
          (m) => Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === "tool_result"),
        );
        if (!hasToolResult) {
          return new Response(
            sse([
              JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } }),
              JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "tu_1", name: "ask_gemini" },
              }),
              JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"prompt":"Analyze"}' },
              }),
              JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
            ]),
            { status: 200 },
          );
        }
        return new Response(
          sse([
            JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12 } } }),
            JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "Parent(Claude) got Gemini answer." },
            }),
            JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } }),
          ]),
          { status: 200 },
        );
      }

      if (u.includes("generativelanguage.googleapis.com")) {
        return new Response(
          sse([
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "Gemini analysis complete" }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
            }),
          ]),
          { status: 200 },
        );
      }

      return new Response(
        sse([
          JSON.stringify({
            choices: [{ delta: { content: `Routed:${modelName}` }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
          "[DONE]",
        ]),
        { status: 200 },
      );
    };

    const router = createMultiProviderModelAdapter({
      defaultProvider: "openrouter",
      providers: {
        openrouter: { apiKey: "or-key", fetchImpl: mockFetch },
        deepseek: { apiKey: "ds-key", fetchImpl: mockFetch },
        anthropic: { apiKey: "ant-key", fetchImpl: mockFetch },
        google: { apiKey: "g-key", fetchImpl: mockFetch },
        opencode: createProviderModelAdapter({ provider: "opencode", apiKey: "oc-key", fetchImpl: mockFetch }),
      },
    });

    const runtime = createAgentRuntime({ model: router });

    // 1. OpenRouter keeps "openai/gpt-4o-mini" slug intact when routed via defaultProvider
    const orRes = await runtime.run(
      { id: "or-agent", instructions: "sys", model: { model: "openai/gpt-4o-mini" } },
      { prompt: "Hello OpenRouter" },
    );
    expect(orRes.status).toBe("Completed");
    if (orRes.status === "Completed") expect(orRes.output).toBe("Routed:openai/gpt-4o-mini");

    // 2. Explicit "provider:model" prefix shorthand routes to deepseek and strips "deepseek:"
    const dsRes = await runtime.run(
      { id: "ds-agent", instructions: "sys", model: { model: "deepseek:deepseek-chat" } },
      { prompt: "Hello DeepSeek" },
    );
    expect(dsRes.status).toBe("Completed");
    if (dsRes.status === "Completed") expect(dsRes.output).toBe("Routed:deepseek-chat");

    // 3. Parent agent on Anthropic delegates child agent on Google Gemini via model.provider
    const childAgent: AgentDefinition = {
      id: "gemini-child",
      instructions: "Analyze concisely",
      model: { provider: "google", model: "gemini-2.5-flash" },
    };
    const parentRes = await runtime.run(
      {
        id: "claude-parent",
        instructions: "Delegate to Gemini",
        model: { provider: "anthropic", model: "claude-sonnet-4-5" },
        tools: [
          createDelegationTool({
            name: "ask_gemini",
            description: "Ask Gemini child",
            targetAgent: childAgent,
          }),
        ],
      },
      { prompt: "Run cross-provider task" },
    );
    expect(parentRes.status).toBe("Completed");
    if (parentRes.status === "Completed") {
      expect(parentRes.output).toBe("Parent(Claude) got Gemini answer.");
    }

    expect(hits.some((h) => h.url.startsWith("https://openrouter.ai/api/v1/chat/completions"))).toBe(true);
    expect(hits.some((h) => h.url.startsWith("https://api.deepseek.com/v1/chat/completions"))).toBe(true);
    expect(hits.some((h) => h.url.startsWith("https://api.anthropic.com/v1/messages"))).toBe(true);
    expect(hits.some((h) => h.url.includes("generativelanguage.googleapis.com"))).toBe(true);

    // Unknown provider fails cleanly
    await expect(
      router.generate({ provider: "nonexistent", model: "x", systemInstructions: "s", messages: [], tools: [] }),
    ).rejects.toBeInstanceOf(TerminalRunError);
  });

  it("maps OpenCode Console presets to the correct protocol endpoints", async () => {
    const urls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      urls.push(String(url));
      const u = String(url);
      if (u.includes("/anthropic/v1/messages")) {
        return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
      }
      if (u.includes("/google/v1beta/")) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }), { status: 200 });
      }
      if (u.endsWith("/responses")) {
        return new Response(JSON.stringify({ status: "completed", output_text: "ok" }), { status: 200 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }), { status: 200 });
    };

    const ocRouter = createMultiProviderModelAdapter({
      providers: {
        opencode: { apiKey: "oc_sk_test", fetchImpl: mockFetch },
        "opencode-responses": { apiKey: "oc_sk_test", fetchImpl: mockFetch },
        "opencode-anthropic": { apiKey: "oc_sk_test", fetchImpl: mockFetch },
        "opencode-google": { apiKey: "oc_sk_test", fetchImpl: mockFetch },
      },
    });

    await ocRouter.generate({ provider: "opencode", model: "deepseek-v4-pro", systemInstructions: "s", messages: [], tools: [] });
    await ocRouter.generate({ provider: "opencode-responses", model: "gpt-5.4", systemInstructions: "s", messages: [], tools: [] });
    await ocRouter.generate({ provider: "opencode-anthropic", model: "claude-sonnet-4-6", systemInstructions: "s", messages: [], tools: [] });
    await ocRouter.generate({ provider: "opencode-google", model: "gemini-3.8-flash", systemInstructions: "s", messages: [], tools: [] });

    expect(urls).toEqual([
      "https://opencode.ai/inference/openai/v1/chat/completions",
      "https://opencode.ai/inference/openai/v1/responses",
      "https://opencode.ai/inference/anthropic/v1/messages",
      "https://opencode.ai/inference/google/v1beta/models/gemini-3.8-flash:generateContent",
    ]);
  });
});
