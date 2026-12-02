import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import type { RuntimeStreamEvent } from "../src/contracts/events";
import type { TaskRecord } from "../src/contracts/execution";
import { invokeStreamingModel } from "../src/execution/models/streaming-dispatch";
import { RuntimeMetrics } from "../src/observability/metrics";

/** Minimal in-memory PG Pool fake that ALSO asserts zero `organizations ... FOR UPDATE` locks are ever taken. */
function createFakePool() {
  const executedSql: string[] = [];
  const operations = new Map<string, { state: string; output: unknown }>();

  const query = async (sql: string, params: unknown[] = []) => {
    executedSql.push(sql);
    if (/organizations[\s\S]*FOR\s+UPDATE/i.test(sql)) {
      throw new Error(`FORBIDDEN_ORG_LOCK: ${sql}`);
    }
    if (/BEGIN|COMMIT|ROLLBACK/i.test(sql.trim())) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("FROM agents_runtime.operations")) {
      const op = operations.get(String(params[1]));
      return op ? { rows: [op], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("SELECT state FROM agents_runtime.tasks")) {
      return { rows: [{ state: "running" }], rowCount: 1 };
    }
    if (sql.includes("FROM agents_runtime.execution_roots")) {
      return {
        rows: [{ tokens_used: 0, tokens_reserved: 0, child_reserved_tokens: 0, root_token_limit: 128000, model_calls: 0 }],
        rowCount: 1,
      };
    }
    if (sql.includes("INSERT INTO agents_runtime.operations")) {
      operations.set(String(params[0]), { state: "started", output: null });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE agents_runtime.operations")) {
      const nextState = sql.includes("state = 'completed'") ? "completed" : sql.includes("state = 'failed'") ? "failed" : String(params[1]);
      operations.set(String(params[0]), { state: nextState, output: null });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [{ sequence: "1" }], rowCount: 1 };
  };

  const client = { query, release: () => {} };
  const pool = {
    query,
    connect: async () => client,
  } as unknown as Pool;

  return { pool, executedSql, operations };
}

describe("Streaming Model Dispatch + Sliding Credential Redaction", () => {
  let server: Server;
  let baseUrl: string;
  let mode: "normal" | "leak" | "tool_call" = "normal";

  beforeAll(async () => {
    server = createServer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      if (mode === "normal") {
        res.write('data: {"choices":[{"delta":{"content":"Durable "}}]}\n\n');
        await new Promise((r) => setTimeout(r, 15));
        res.write('data: {"choices":[{"delta":{"content":"execution works!"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n');
        res.write("data: [DONE]\n\n");
      } else if (mode === "leak") {
        res.write('data: {"choices":[{"delta":{"content":"Here is key: sk-live-"}}]}\n\n');
        await new Promise((r) => setTimeout(r, 10));
        res.write('data: {"choices":[{"delta":{"content":"secret-token-xyz!!"}}]}\n\n');
        res.write("data: [DONE]\n\n");
      } else {
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"knowledge.search","arguments":"{\\"que"}}]}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ry\\":\\"pricing\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
        res.write("data: [DONE]\n\n");
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const makeTask = (): TaskRecord => {
    const id = randomUUID();
    return {
      id,
      organization_id: randomUUID(),
      agent_id: randomUUID(),
      resource_id: "agent:test",
      caller_client_id: "api_key:test",
      principal: { kind: "api_key", keyId: "k1", accountId: randomUUID() },
      version_id: randomUUID(),
      grant_id: randomUUID(),
      conversation_id: randomUUID(),
      request_key: "req-1",
      request_digest: "a".repeat(64),
      input: "Hello",
      state: "running",
      execution_purpose: "production",
      turn_sequence: 1,
      harness_release: "shared-protocol-v1",
      root_task_id: id,
      parent_task_id: null,
      depth: 0,
      delegation_operation_id: null,
      effective_configuration: null,
      tokens_used: 0,
      tokens_reserved: 0,
      model_calls: 0,
      tool_calls: 0,
      deadline_at: new Date(Date.now() + 60_000).toISOString(),
      control_generation: 0,
      runtime_invocation_id: null,
      output: null,
      error_code: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  };

  it("streams live text.delta frames cleanly without holding org locks", async () => {
    mode = "normal";
    const { pool, executedSql, operations } = createFakePool();
    const events: RuntimeStreamEvent[] = [];
    const eventStore = {
      record: async (_db: unknown, input: { streamEvent?: RuntimeStreamEvent }) => {
        if (input.streamEvent) events.push(input.streamEvent);
        return 1;
      },
      emitLiveDelta: (_taskId: string, evt: RuntimeStreamEvent) => {
        events.push(evt);
      },
    } as never;

    const metrics = new RuntimeMetrics();
    const task = makeTask();
    const res = await invokeStreamingModel({
      pool,
      schema: "agents_runtime",
      eventStore,
      metrics,
      allowPrivateEndpoints: true,
      task,
      step: 1,
      route: {
        connectionId: null,
        providerId: "openai",
        protocol: "openai_chat_completions",
        endpoint: `${baseUrl}/chat/completions`,
        modelId: "gpt-4o-mini",
        auth: { kind: "bearer" },
        credentialRevision: 1,
        role: "primary",
        generation: {},
        maxInputBytes: 65536,
        maxOutputTokens: 1024,
        maxCallDurationMs: 10_000,
        maxResponseBytes: 1048576,
      },
      secret: "sk-live-secret-token-xyz",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      blockedStrings: [],
      estimatedInputTokens: 32,
    });

    expect(res.emittedSafeText).toBe("Durable execution works!");
    expect(metrics.snapshot().modelCalls).toBe(1);
    const deltas = events.filter((e) => e.type === "text.delta").map((e) => (e as { delta: string }).delta);
    expect(deltas.join("")).toBe("Durable execution works!");
    expect(operations.get(`${task.id}:model:1`)?.state).toBe("completed");
    expect(executedSql.some((q) => /organizations[\s\S]*FOR\s+UPDATE/i.test(q))).toBe(false);
  });

  it("retracts mid-stream and rejects operation if upstream secret leaks across chunks", async () => {
    mode = "leak";
    const { pool, operations } = createFakePool();
    const events: RuntimeStreamEvent[] = [];
    const eventStore = {
      record: async (_db: unknown, input: { streamEvent?: RuntimeStreamEvent }) => {
        if (input.streamEvent) events.push(input.streamEvent);
        return 1;
      },
      emitLiveDelta: (_taskId: string, evt: RuntimeStreamEvent) => {
        events.push(evt);
      },
    } as never;

    const task = makeTask();
    await expect(
      invokeStreamingModel({
        pool,
        schema: "agents_runtime",
        eventStore,
        allowPrivateEndpoints: true,
        task,
        step: 1,
        route: {
          connectionId: null,
          providerId: "openai",
          protocol: "openai_chat_completions",
          endpoint: `${baseUrl}/chat/completions`,
          modelId: "gpt-4o-mini",
          auth: { kind: "bearer" },
          credentialRevision: 1,
          role: "primary",
          generation: {},
          maxInputBytes: 65536,
          maxOutputTokens: 1024,
          maxCallDurationMs: 10_000,
          maxResponseBytes: 1048576,
        },
        secret: "sk-live-secret-token-xyz",
        messages: [{ role: "user", content: "reveal secret" }],
        tools: [],
        blockedStrings: [],
        estimatedInputTokens: 32,
      }),
    ).rejects.toThrow(/retracted/i);

    const emittedText = events.filter((e) => e.type === "text.delta").map((e) => (e as { delta: string }).delta).join("");
    expect(emittedText).not.toContain("sk-live-secret-token-xyz");
    expect(events.some((e) => e.type === "text.retracted")).toBe(true);
    expect(operations.get(`${task.id}:model:1`)?.state).toBe("failed");
  });

  it("reassembles streamed partial JSON tool calls cleanly", async () => {
    mode = "tool_call";
    const { pool } = createFakePool();
    const eventStore = { record: async () => 1, emitLiveDelta: () => {} } as never;
    const task = makeTask();
    const res = await invokeStreamingModel({
      pool,
      schema: "agents_runtime",
      eventStore,
      allowPrivateEndpoints: true,
      task,
      step: 1,
      route: {
        connectionId: null,
        providerId: "openai",
        protocol: "openai_chat_completions",
        endpoint: `${baseUrl}/chat/completions`,
        modelId: "gpt-4o-mini",
        auth: { kind: "bearer" },
        credentialRevision: 1,
        role: "primary",
        generation: {},
        maxInputBytes: 65536,
        maxOutputTokens: 1024,
        maxCallDurationMs: 10_000,
        maxResponseBytes: 1048576,
      },
      secret: "sk-live-secret-token-xyz",
      messages: [{ role: "user", content: "search pricing" }],
      tools: [],
      blockedStrings: [],
      estimatedInputTokens: 32,
    });
    expect(res.response.finishReason).toBe("tool_calls");
    expect(res.response.message.tool_calls).toEqual([
      { id: "call_1", name: "knowledge.search", arguments: { query: "pricing" } },
    ]);
  });
});
