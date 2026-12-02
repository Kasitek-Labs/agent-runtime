import { randomUUID } from "node:crypto";
import { PlatformError } from "../../contracts/primitives";
import type { HarnessMessage, HarnessToolCall, ModelUsage, ToolDefinition } from "../../contracts/model-messages";
import type { ModelProtocol, ProviderAuth, ResolvedModelRoute } from "../../contracts/model-providers";
import { createModelFetch, ModelNetworkError, type ModelFetch } from "../../infrastructure/model-network";

export interface ModelTransportRequest {
  route: ResolvedModelRoute;
  apiKey: string;
  messages: HarnessMessage[];
  tools?: ToolDefinition[];
  maxOutputTokens: number;
  deadlineAt: number;
  signal?: AbortSignal;
  allowPrivateEndpoints?: boolean;
  onTextDelta?: (delta: string) => void;
  onPayloadReady?: (payload: Record<string, unknown>) => Promise<void> | void;
}

export interface ModelTransportResponse {
  message: {
    role: "assistant";
    content: string;
    tool_calls?: HarnessToolCall[];
  };
  finishReason: string;
  usage: ModelUsage;
  providerRequestId?: string;
}

export class ProviderTransportError extends PlatformError {
  constructor(
    code: string,
    readonly outcome: "rejected" | "uncertain",
    status = 502,
    message = code,
  ) {
    super(code, status, message);
    this.name = "ProviderTransportError";
  }
}

function buildAuthHeaders(auth: ProviderAuth, apiKey: string): Record<string, string> {
  if (auth.kind === "bearer") return { authorization: `Bearer ${apiKey}` };
  return { [auth.headerName]: apiKey };
}

function endpointUrl(endpoint: string, protocol: ModelProtocol, modelId: string): URL {
  const base = new URL(endpoint);
  const cleanPath = base.pathname.replace(/\/+$/, "");
  if (protocol === "openai_chat_completions") {
    base.pathname = cleanPath.endsWith("/chat/completions") ? cleanPath : `${cleanPath}/chat/completions`;
    return base;
  }
  if (protocol === "openai_responses") {
    base.pathname = cleanPath.endsWith("/responses") ? cleanPath : `${cleanPath}/responses`;
    return base;
  }
  if (protocol === "anthropic_messages") {
    base.pathname = cleanPath.endsWith("/messages") ? cleanPath : `${cleanPath}/messages`;
    return base;
  }
  const cleanModel = modelId.replace(/^models\//, "");
  base.pathname = `${cleanPath}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`;
  base.search = "?alt=sse";
  return base;
}

function buildOpenAIChatBody(req: ModelTransportRequest): Record<string, unknown> {
  const messages = req.messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      };
    }
    if (m.role === "tool") {
      return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
  return {
    model: req.route.modelId,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.maxOutputTokens,
    ...(req.route.generation.temperature !== undefined ? { temperature: req.route.generation.temperature } : {}),
    ...(req.route.generation.topP !== undefined ? { top_p: req.route.generation.topP } : {}),
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
  };
}

function buildAnthropicBody(req: ModelTransportRequest): Record<string, unknown> {
  const systemParts = req.messages.filter((m) => m.role === "system").map((m) => m.content);
  const messages: Record<string, unknown>[] = [];
  for (const m of req.messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      messages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.tool_calls ?? []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
      }
      messages.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
    } else if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.tool_call_id, content: m.content };
      const last = messages.at(-1);
      if (last && last.role === "user" && Array.isArray(last.content)) {
        (last.content as Record<string, unknown>[]).push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
    }
  }
  return {
    model: req.route.modelId,
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    messages,
    max_tokens: req.maxOutputTokens,
    stream: true,
    ...(req.route.generation.temperature !== undefined ? { temperature: req.route.generation.temperature } : {}),
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }
      : {}),
  };
}

function buildGoogleBody(req: ModelTransportRequest): Record<string, unknown> {
  const systemParts = req.messages.filter((m) => m.role === "system").map((m) => ({ text: m.content }));
  const contents: Record<string, unknown>[] = [];
  const callNames = new Map<string, string>();
  for (const m of req.messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content }] });
    } else if (m.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.tool_calls ?? []) {
        callNames.set(tc.id, tc.name);
        parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
      }
      contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: m.name ?? callNames.get(m.tool_call_id) ?? "tool",
              response: { output: m.content },
            },
          },
        ],
      });
    }
  }
  return {
    ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
    contents,
    generationConfig: {
      maxOutputTokens: req.maxOutputTokens,
      ...(req.route.generation.temperature !== undefined ? { temperature: req.route.generation.temperature } : {}),
      ...(req.route.generation.topP !== undefined ? { topP: req.route.generation.topP } : {}),
    },
    ...(req.tools?.length
      ? {
          tools: [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        }
      : {}),
  };
}

async function* iterateSseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) yield { event: eventName, data: dataLines.join("\n") };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function callProviderModel(
  req: ModelTransportRequest,
  networkFactory: (policy: Parameters<typeof createModelFetch>[0]) => ModelFetch = createModelFetch,
): Promise<ModelTransportResponse> {
  const url = endpointUrl(req.route.endpoint, req.route.protocol, req.route.modelId);
  let bodyObj: Record<string, unknown>;
  if (req.route.protocol === "anthropic_messages") bodyObj = buildAnthropicBody(req);
  else if (req.route.protocol === "google_generate_content") bodyObj = buildGoogleBody(req);
  else bodyObj = buildOpenAIChatBody(req);

  await req.onPayloadReady?.(bodyObj);
  const serializedBody = JSON.stringify(bodyObj);

  const authHeaders = buildAuthHeaders(req.route.auth, req.apiKey);
  if (req.route.protocol === "anthropic_messages") {
    authHeaders["anthropic-version"] = "2023-06-01";
  }

  const fetchImpl = networkFactory({
    authorizeUrl: (candidate) => candidate.origin === url.origin && candidate.pathname === url.pathname,
    headers: { ...authHeaders, "content-type": "application/json", accept: "text/event-stream, application/json" },
    maxRequestBytes: req.route.maxInputBytes * 2,
    maxResponseBytes: req.route.maxResponseBytes,
    deadlineAt: req.deadlineAt,
    connectTimeoutMs: req.route.maxCallDurationMs,
    idleTimeoutMs: req.route.maxCallDurationMs,
    progressTimeoutMs: req.route.maxCallDurationMs,
    signal: req.signal,
    allowPrivateEndpoints: req.allowPrivateEndpoints,
  });

  let response: Response;
  try {
    response = await fetchImpl(url.href, { method: "POST", body: serializedBody });
  } catch (err) {
    if (err instanceof ModelNetworkError) {
      const outcome = err.code === "DESTINATION_DENIED" || err.code === "PRIVATE_ADDRESS_DENIED" || err.code === "REQUEST_LIMIT"
        ? "rejected"
        : "uncertain";
      throw new ProviderTransportError(`MODEL_NETWORK_${err.code}`, outcome, 502, err.message);
    }
    throw new ProviderTransportError("MODEL_NETWORK_ERROR", "uncertain", 502, String(err));
  }

  const providerRequestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    const outcome = response.status >= 400 && response.status < 500 && response.status !== 429 ? "rejected" : "uncertain";
    throw new ProviderTransportError(
      `MODEL_HTTP_${response.status}`,
      outcome,
      response.status,
      errText.slice(0, 400) || `Provider returned HTTP ${response.status}`,
    );
  }

  if (!response.body) {
    throw new ProviderTransportError("MODEL_EMPTY_RESPONSE", "uncertain", 502);
  }

  const contentType = response.headers.get("content-type") ?? "";
  let textContent = "";
  let finishReason = "stop";
  const usage: ModelUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const toolCallsByIndex = new Map<number, { id: string; name: string; argsRaw: string }>();

  if (!contentType.includes("text/event-stream")) {
    // Non-streaming JSON fallback (e.g. simple mocks or non-SSE responses)
    const json = (await response.json()) as Record<string, unknown>;
    const choices = json.choices as Array<Record<string, unknown>> | undefined;
    if (choices?.[0]) {
      const msg = (choices[0].message ?? {}) as Record<string, unknown>;
      textContent = typeof msg.content === "string" ? msg.content : "";
      if (textContent) req.onTextDelta?.(textContent);
      finishReason = typeof choices[0].finish_reason === "string" ? choices[0].finish_reason : "stop";
      const rawCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<Record<string, unknown>>) : [];
      for (const [idx, call] of rawCalls.entries()) {
        const fn = (call.function ?? {}) as Record<string, unknown>;
        toolCallsByIndex.set(idx, {
          id: typeof call.id === "string" ? call.id : randomUUID(),
          name: String(fn.name ?? ""),
          argsRaw: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        });
      }
      const u = json.usage as Record<string, number> | undefined;
      if (u) {
        usage.inputTokens = u.prompt_tokens ?? u.input_tokens ?? 0;
        usage.outputTokens = u.completion_tokens ?? u.output_tokens ?? 0;
        usage.totalTokens = u.total_tokens ?? usage.inputTokens + usage.outputTokens;
      }
    }
  } else {
    for await (const frame of iterateSseFrames(response.body)) {
      if (frame.data === "[DONE]") break;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (req.route.protocol === "anthropic_messages") {
        const kind = parsed.type as string | undefined;
        if (kind === "content_block_start") {
          const idx = Number(parsed.index ?? 0);
          const block = parsed.content_block as Record<string, unknown> | undefined;
          if (block?.type === "tool_use") {
            toolCallsByIndex.set(idx, { id: String(block.id ?? randomUUID()), name: String(block.name ?? ""), argsRaw: "" });
          }
        } else if (kind === "content_block_delta") {
          const idx = Number(parsed.index ?? 0);
          const delta = parsed.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            textContent += delta.text;
            req.onTextDelta?.(delta.text);
          } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
            const existing = toolCallsByIndex.get(idx);
            if (existing) existing.argsRaw += delta.partial_json;
          }
        } else if (kind === "message_delta") {
          const d = parsed.delta as Record<string, unknown> | undefined;
          if (typeof d?.stop_reason === "string") finishReason = d.stop_reason;
          const u = parsed.usage as Record<string, number> | undefined;
          if (u?.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
        } else if (kind === "message_start") {
          const msg = parsed.message as Record<string, unknown> | undefined;
          const u = msg?.usage as Record<string, number> | undefined;
          if (u?.input_tokens !== undefined) usage.inputTokens = u.input_tokens;
        }
        usage.totalTokens = usage.inputTokens + usage.outputTokens;
      } else if (req.route.protocol === "google_generate_content") {
        const candidates = parsed.candidates as Array<Record<string, unknown>> | undefined;
        const cand = candidates?.[0];
        const parts = ((cand?.content as Record<string, unknown> | undefined)?.parts ?? []) as Array<Record<string, unknown>>;
        for (const part of parts) {
          if (typeof part.text === "string" && part.text) {
            textContent += part.text;
            req.onTextDelta?.(part.text);
          }
          if (part.functionCall && typeof part.functionCall === "object") {
            const fc = part.functionCall as Record<string, unknown>;
            const idx = toolCallsByIndex.size;
            toolCallsByIndex.set(idx, {
              id: typeof fc.id === "string" ? fc.id : randomUUID(),
              name: String(fc.name ?? ""),
              argsRaw: JSON.stringify(fc.args ?? {}),
            });
          }
        }
        if (typeof cand?.finishReason === "string") finishReason = cand.finishReason.toLowerCase();
        const um = parsed.usageMetadata as Record<string, number> | undefined;
        if (um) {
          usage.inputTokens = um.promptTokenCount ?? 0;
          usage.outputTokens = um.candidatesTokenCount ?? 0;
          usage.totalTokens = um.totalTokenCount ?? usage.inputTokens + usage.outputTokens;
        }
      } else {
        // OpenAI Chat Completions & compatible endpoints (OpenRouter, vLLM, Ollama, Azure, Together, etc.)
        const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
        const choice = choices?.[0];
        if (choice) {
          const delta = (choice.delta ?? {}) as Record<string, unknown>;
          if (typeof delta.content === "string" && delta.content.length > 0) {
            textContent += delta.content;
            req.onTextDelta?.(delta.content);
          }
          const deltaCalls = Array.isArray(delta.tool_calls) ? (delta.tool_calls as Array<Record<string, unknown>>) : [];
          for (const dc of deltaCalls) {
            const idx = Number(dc.index ?? 0);
            const fn = (dc.function ?? {}) as Record<string, unknown>;
            const entry = toolCallsByIndex.get(idx) ?? {
              id: typeof dc.id === "string" ? dc.id : randomUUID(),
              name: "",
              argsRaw: "",
            };
            if (typeof dc.id === "string" && dc.id) entry.id = dc.id;
            if (typeof fn.name === "string" && fn.name) entry.name += fn.name;
            if (typeof fn.arguments === "string" && fn.arguments) entry.argsRaw += fn.arguments;
            toolCallsByIndex.set(idx, entry);
          }
          if (typeof choice.finish_reason === "string" && choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
        }
        const u = parsed.usage as Record<string, number> | undefined;
        if (u) {
          usage.inputTokens = u.prompt_tokens ?? u.input_tokens ?? 0;
          usage.outputTokens = u.completion_tokens ?? u.output_tokens ?? 0;
          usage.totalTokens = u.total_tokens ?? usage.inputTokens + usage.outputTokens;
        }
      }
    }
  }

  const toolCalls: HarnessToolCall[] = [];
  for (const [, tc] of [...toolCallsByIndex.entries()].sort((a, b) => a[0] - b[0])) {
    let args: Record<string, unknown> = {};
    if (tc.argsRaw.trim()) {
      try {
        const parsedArgs = JSON.parse(tc.argsRaw);
        if (parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)) {
          args = parsedArgs as Record<string, unknown>;
        }
      } catch {
        throw new ProviderTransportError("MODEL_TOOL_CALL_ARGS_INVALID", "uncertain", 502, `Invalid JSON arguments for ${tc.name}`);
      }
    }
    toolCalls.push({ id: tc.id, name: tc.name, arguments: args });
  }

  return {
    message: {
      role: "assistant",
      content: textContent,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    },
    finishReason: toolCalls.length ? "tool_calls" : finishReason,
    usage,
    providerRequestId,
  };
}
