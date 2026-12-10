import { describe, expect, it } from "vitest";
import {
  GoogleGeminiFetchAdapter,
  RetryableOperationError,
  TerminalRunError,
  createGoogleGeminiFetchAdapter,
  createProviderModelAdapter,
} from "../src/index.js";

const baseRequest = {
  model: "gemini-test",
  systemInstructions: "sys",
  messages: [{ role: "user" as const, content: "hi" }],
  tools: [],
};

describe("GoogleGeminiFetchAdapter", () => {
  it("parses non-streaming function calls and usage, and sends Gemini-shaped requests", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const adapter = new GoogleGeminiFetchAdapter({
      apiKey: "AIza-test",
      baseUrl: "https://example.invalid/v1beta",
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        id: "fc_1",
                        name: "lookup_menu",
                        args: { partySize: 8 },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 30,
              candidatesTokenCount: 12,
              totalTokenCount: 42,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await adapter.generate({
      ...baseRequest,
      tools: [
        {
          name: "lookup_menu",
          description: "Lookup platters",
          inputSchema: { type: "object", properties: { partySize: { type: "integer" } } },
        },
      ],
      toolChoice: "auto",
    });

    expect(seenUrl).toBe("https://example.invalid/v1beta/models/gemini-test:generateContent");
    expect(seenHeaders["x-goog-api-key"]).toBe("AIza-test");
    expect(seenBody.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect(seenBody.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "lookup_menu",
            description: "Lookup platters",
            parameters: { type: "object", properties: { partySize: { type: "integer" } } },
          },
        ],
      },
    ]);
    expect(seenBody.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    // Function calls present => finishReason normalises to tool_calls.
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([
      { callId: "fc_1", name: "lookup_menu", arguments: { partySize: 8 } },
    ]);
    expect(res.usage.totalTokens).toBe(42);
  });

  it("streams SSE text deltas and function calls", async () => {
    const ssePayload = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"world"}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"fc_9","name":"ping","args":{"x":1}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3,"totalTokenCount":10}}\n\n',
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload.slice(0, 60)));
        controller.enqueue(encoder.encode(ssePayload.slice(60)));
        controller.close();
      },
    });

    const adapter = new GoogleGeminiFetchAdapter({
      apiKey: "AIza-test",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });

    const deltas: string[] = [];
    const toolDeltas: string[] = [];
    const res = await adapter.generate(baseRequest, {
      onDelta: (d) => deltas.push(d.delta),
      onToolCallDelta: (d) => toolDeltas.push(d.name ?? ""),
    });

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(res.content).toBe("Hello world");
    expect(toolDeltas).toEqual(["ping"]);
    expect(res.toolCalls).toEqual([{ callId: "fc_9", name: "ping", arguments: { x: 1 } }]);
    expect(res.finishReason).toBe("tool_calls");
    expect(res.usage.totalTokens).toBe(10);
  });

  it("maps HTTP 429/5xx to retryable and other failures to terminal errors", async () => {
    const retryable = new GoogleGeminiFetchAdapter({
      apiKey: "AIza-test",
      fetchImpl: async () => new Response("slow down", { status: 429 }),
    });
    await expect(retryable.generate(baseRequest)).rejects.toBeInstanceOf(RetryableOperationError);

    const terminal = new GoogleGeminiFetchAdapter({
      apiKey: "AIza-test",
      fetchImpl: async () => new Response("bad key", { status: 400 }),
    });
    await expect(terminal.generate(baseRequest)).rejects.toBeInstanceOf(TerminalRunError);

    const inBody = new GoogleGeminiFetchAdapter({
      apiKey: "AIza-test",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: 403, message: "denied" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(inBody.generate(baseRequest)).rejects.toBeInstanceOf(TerminalRunError);
  });

  it("requires an apiKey unless explicitly optional, and resolves via the provider preset", async () => {
    expect(() => new GoogleGeminiFetchAdapter({})).toThrow(TerminalRunError);
    const viaPreset = createProviderModelAdapter({
      provider: "google",
      apiKey: "AIza-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const viaFactory = createGoogleGeminiFetchAdapter({ apiKey: "AIza-test" });
    expect(viaFactory.id).toBe("google-gemini-fetch");
    const res = await viaPreset.generate(baseRequest);
    expect(res.content).toBe("ok");
    expect(res.finishReason).toBe("stop");
  });
});
