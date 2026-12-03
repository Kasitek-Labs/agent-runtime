import {
  RetryableOperationError,
  TerminalRunError,
  type JsonObject,
  type Message,
  type ModelGenerateOptions,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
  type ToolCallRequest,
} from "../../contracts/index.js";

export interface OpenAICompatibleFetchOptions {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

interface WireToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface WireCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
}

interface WireStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: WireCompletionResponse["usage"];
}

function toWireMessages(systemInstructions: string, messages: readonly Message[]): WireMessage[] {
  const out: WireMessage[] = [{ role: "system", content: systemInstructions }];
  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content });
    } else if (msg.role === "assistant") {
      out.push({
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls?.map((tc) => ({
          id: tc.callId,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
    } else {
      out.push({
        role: "tool",
        tool_call_id: msg.callId,
        name: msg.toolName,
        content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
    }
  }
  return out;
}

function parseToolArguments(raw: string | undefined): JsonObject {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
    return { _raw: raw };
  } catch {
    return { _malformedJson: raw };
  }
}

function normalizeFinishReason(reason: string | null | undefined, hasToolCalls: boolean): ModelResponse["finishReason"] {
  if (reason === "tool_calls" || hasToolCalls) return "tool_calls";
  if (reason === "length") return "length";
  if (reason === "content_filter") return "error";
  return "stop";
}

export class OpenAICompatibleFetchAdapter implements ModelProviderPort {
  readonly id = "openai-compatible-fetch";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAICompatibleFetchOptions) {
    if (!options.apiKey) {
      throw new TerminalRunError("OpenAICompatibleFetchAdapter requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    const streaming = typeof options?.onDelta === "function";
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toWireMessages(request.systemInstructions, request.messages),
      stream: streaming,
    };
    if (streaming) {
      body.stream_options = { include_usage: true };
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          ...this.headers,
        },
        body: JSON.stringify(body),
        signal: options?.signal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new TerminalRunError("Model HTTP request aborted", undefined, err);
      }
      throw new RetryableOperationError("Model HTTP request failed due to network error", undefined, err);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableOperationError(
          `Model provider returned transient HTTP ${response.status}`,
          { status: response.status, body: errText.slice(0, 500) },
        );
      }
      throw new TerminalRunError(
        `Model provider returned HTTP ${response.status}: ${errText.slice(0, 500)}`,
        { status: response.status },
      );
    }

    if (!streaming) {
      const data = (await response.json()) as WireCompletionResponse;
      const choice = data.choices?.[0];
      const msg = choice?.message;
      const toolCalls: ToolCallRequest[] = (msg?.tool_calls ?? []).map((tc, idx) => ({
        callId: tc.id || `call_${idx}`,
        name: tc.function?.name ?? "",
        arguments: parseToolArguments(tc.function?.arguments),
      }));
      const inputTokens = data.usage?.prompt_tokens ?? 0;
      const outputTokens = data.usage?.completion_tokens ?? 0;
      return {
        content: msg?.content ?? "",
        toolCalls,
        finishReason: normalizeFinishReason(choice?.finish_reason, toolCalls.length > 0),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
          cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens,
        },
      };
    }

    if (!response.body) {
      throw new TerminalRunError("Model streaming response had empty body");
    }

    return this.consumeSseStream(response.body, options.onDelta!);
  }

  private async consumeSseStream(
    body: ReadableStream<Uint8Array>,
    onDelta: (delta: { type: "text.delta"; delta: string }) => void,
  ): Promise<ModelResponse> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let finishReasonRaw: string | null | undefined;
    let usage: WireCompletionResponse["usage"] | undefined;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") return;
      const chunk = JSON.parse(payload) as WireStreamChunk;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReasonRaw = choice.finish_reason;
      }
      const delta = choice.delta;
      if (delta?.content) {
        content += delta.content;
        onDelta({ type: "text.delta", delta: delta.content });
      }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const entry = toolAcc.get(tc.index) ?? {
            id: tc.id ?? `call_${tc.index}`,
            name: "",
            args: "",
          };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
          toolAcc.set(tc.index, entry);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          processLine(line);
          nlIdx = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          processLine(line);
        }
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ToolCallRequest[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        callId: entry.id,
        name: entry.name,
        arguments: parseToolArguments(entry.args),
      }));
    const inputTokens = usage?.prompt_tokens ?? 0;
    const outputTokens = usage?.completion_tokens ?? 0;

    return {
      content,
      toolCalls,
      finishReason: normalizeFinishReason(finishReasonRaw, toolCalls.length > 0),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
      },
    };
  }
}

export function createOpenAICompatibleFetchAdapter(
  options: OpenAICompatibleFetchOptions,
): OpenAICompatibleFetchAdapter {
  return new OpenAICompatibleFetchAdapter(options);
}
