import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentRuntime, type AgentRuntimeInstance } from "../src/composition/create-runtime";
import { loadRuntimeConfig } from "../src/infrastructure/config";
import { ContextBuilder } from "../src/execution/context/context-builder";
import { invokeStreamingModel } from "../src/execution/models/streaming-dispatch";
import { TaskLifecycleStore } from "../src/execution/lifecycle/task-lifecycle";
import { ModelProviderResolver } from "../src/execution/models/provider-resolver";
import { ToolReviewStore } from "../src/capabilities/tool-reviews";

const execFileAsync = promisify(execFile);

const PG18_BIN = "/usr/lib/postgresql/18/bin";
const HAS_LOCAL_PG = existsSync(join(PG18_BIN, "initdb")) && existsSync(join(PG18_BIN, "pg_ctl"));

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

describe.skipIf(!HAS_LOCAL_PG)("Real PostgreSQL 18 + pgvector End-to-End Integration", () => {
  let pgDataDir = "";
  let databaseUrl = "";
  let llmServer: Server;
  let llmBaseUrl = "";
  let runtime: AgentRuntimeInstance;
  let app: Awaited<ReturnType<AgentRuntimeInstance["buildHttpApp"]>>;
  const apiKey = "rt_test_e2e_key_1234567890";

  beforeAll(async () => {
    // 1. Start isolated ephemeral PostgreSQL 18 cluster in /tmp (touches zero external databases)
    const pgPort = await findFreePort();
    pgDataDir = mkdtempSync(join(tmpdir(), "kasitek-rt-pg-"));
    await execFileAsync(join(PG18_BIN, "initdb"), ["-D", pgDataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8"]);
    await execFileAsync(join(PG18_BIN, "pg_ctl"), [
      "-D", pgDataDir,
      "-o", `-p ${pgPort} -k ${pgDataDir} -h 127.0.0.1`,
      "-l", join(pgDataDir, "postgres.log"),
      "start",
    ]);
    await execFileAsync(join(PG18_BIN, "createdb"), ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "runtime_test"]);
    databaseUrl = `postgres://postgres@127.0.0.1:${pgPort}/runtime_test`;

    // 2. Start mock streaming OpenAI-compatible server
    llmServer = createServer(async (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"Verified "}}]}\n\n');
      await new Promise((r) => setTimeout(r, 15));
      res.write('data: {"choices":[{"delta":{"content":"end-to-end!"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":18,"completion_tokens":4,"total_tokens":22}}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
    const llmAddr = llmServer.address() as { port: number };
    llmBaseUrl = `http://127.0.0.1:${llmAddr.port}/v1`;

    // 3. Boot runtime against custom schema (`custom_rt`)
    const cfg = loadRuntimeConfig({
      DATABASE_URL: databaseUrl,
      RUNTIME_DB_SCHEMA: "custom_rt",
      RUNTIME_BOOTSTRAP_API_KEY: apiKey,
      OPENAI_API_KEY: "sk-e2e-mock-secret-9999",
      OPENAI_BASE_URL: llmBaseUrl,
      ALLOW_PRIVATE_MODEL_ENDPOINTS: "true",
      DEFAULT_MODEL_PROVIDER: "openai",
      DEFAULT_MODEL_ID: "gpt-4o-mini",
    });

    runtime = await createAgentRuntime({}, {
      config: cfg,
      ensureSchema: true,
      startEventBus: true,
      startDispatcher: false,
      startReaper: false,
    });
    await runtime.startBackground();
    app = await runtime.buildHttpApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await runtime?.shutdown();
    if (llmServer) await new Promise<void>((r) => llmServer.close(() => r()));
    if (pgDataDir) {
      await execFileAsync(join(PG18_BIN, "pg_ctl"), ["-D", pgDataDir, "-m", "immediate", "stop"]).catch(() => {});
      rmSync(pgDataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles health, Day-1 auto-published agents, knowledge ingestion & search, memory, and idempotent runs", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ok: true, postgres: true, schema: "custom_rt" });

    // Knowledge ingestion & search
    const kb = await app.inject({
      method: "POST",
      url: "/v1/knowledge",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        name: "Runtime Handbook",
        content: "# Architecture\nDurable execution uses Postgres LISTEN/NOTIFY plus Restate workflows.\n\n# Safety\nCredentials are scrubbed mid-stream.",
      },
    });
    expect(kb.statusCode).toBe(201);
    const kbBody = kb.json();
    expect(kbBody.chunkCount).toBeGreaterThanOrEqual(2);

    // Create auto-published agent
    const agentRes = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        name: "e2e-agent",
        configuration: {
          instructions: "Answer using handbook facts.",
          sourceRevisionIds: [kbBody.revisionId],
          memory: { enabled: true },
          capabilities: { delegation: { enabled: true }, sandbox: { enabled: false } },
        },
      },
    });
    expect(agentRes.statusCode).toBe(201);
    const createdAgent = agentRes.json();
    expect(createdAgent.publishedVersion.number).toBe(1);
    expect(createdAgent.agent.defaultVersionId).toBe(createdAgent.publishedVersion.id);

    // Propose memory & retrieve
    const memPost = await app.inject({
      method: "POST",
      url: `/v1/agents/${createdAgent.agent.id}/memory`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { kind: "semantic", content: "Preferred deployment region is eu-west-1" },
    });
    expect(memPost.statusCode).toBe(201);

    // Start run & check idempotency replay
    const runStart = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        agentId: createdAgent.agent.id,
        requestKey: "e2e-req-1",
        input: "How does durable execution work in eu-west-1?",
      },
    });
    expect(runStart.statusCode).toBe(202);
    const runBody = runStart.json();
    expect(runBody.replayed).toBe(false);

    const replay = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        agentId: createdAgent.agent.id,
        requestKey: "e2e-req-1",
        input: "How does durable execution work in eu-west-1?",
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().taskId).toBe(runBody.taskId);
    expect(replay.json().replayed).toBe(true);

    // Verify conflict when requestKey reused with different input
    const conflict = await app.inject({
      method: "POST",
      url: "/v1/runs",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        agentId: createdAgent.agent.id,
        requestKey: "e2e-req-1",
        input: "Different question",
      },
    });
    expect(conflict.statusCode).toBe(409);

    // Run lifecycle + ContextBuilder + invokeStreamingModel + SSE live & persisted NOTIFY stream
    const lifecycle = new TaskLifecycleStore(runtime.pool, runtime.schema, runtime.eventStore, runtime.metrics);
    const ctxBuilder = new ContextBuilder(runtime.pool, runtime.schema, runtime.memoryStore);
    const resolver = new ModelProviderResolver(runtime.pool, runtime.schema, runtime.vault, runtime.config);

    // Subscribe via RuntimeEventBus live delta & PG signal before running turn
    const liveDeltas: string[] = [];
    const pgSignals: number[] = [];
    const unsubLive = runtime.eventBus.subscribeLive(runBody.taskId, (e) => {
      if (e.type === "text.delta") liveDeltas.push(e.delta);
    });
    const unsubPg = runtime.eventBus.subscribePersistedSignal(runBody.taskId, (seq) => pgSignals.push(seq));

    await lifecycle.ensureRunning(runBody.taskId);
    const { task, configuration } = await lifecycle.loadTaskWithConfig(runBody.taskId);
    const built = await ctxBuilder.buildStepContext({ task, configuration, step: 1, workingMessages: [] });
    expect(built.sourceReferences.length).toBeGreaterThanOrEqual(1);
    expect(built.messages[0]!.content).toContain("eu-west-1");

    const target = await resolver.resolveForAgent(task.organization_id, configuration);
    const modelRes = await invokeStreamingModel({
      pool: runtime.pool,
      schema: runtime.schema,
      eventStore: runtime.eventStore,
      metrics: runtime.metrics,
      allowPrivateEndpoints: true,
      task,
      step: 1,
      route: target.route,
      secret: target.secret,
      messages: built.messages,
      tools: [],
      blockedStrings: built.blockedStrings,
      estimatedInputTokens: built.estimatedTokens,
    });
    expect(modelRes.emittedSafeText).toBe("Verified end-to-end!");
    expect(liveDeltas.join("")).toBe("Verified end-to-end!");

    // Delegation spawn while parent is still running reserves child budget & enqueues child task
    const del = await runtime.delegationStore.spawnDelegatedTask({
      parentTask: task,
      operationId: `${task.id}:del:1`,
      slot: 0,
      childInput: "Sub-task check",
    });
    expect(del.childTaskId).toBeTruthy();

    await lifecycle.appendConversationMessage({
      organizationId: task.organization_id,
      conversationId: task.conversation_id,
      taskId: task.id,
      role: "assistant",
      content: modelRes.emittedSafeText,
    });
    await lifecycle.settle({
      taskId: task.id,
      state: "completed",
      output: modelRes.emittedSafeText,
      errorCode: null,
    });

    // Give PG NOTIFY 150ms to deliver asynchronously over TCP socket
    await new Promise((r) => setTimeout(r, 150));
    unsubLive();
    unsubPg();
    expect(pgSignals.length).toBeGreaterThanOrEqual(1);

    // SSE endpoint replays persisted events cleanly for terminal run
    const sse = await app.inject({
      method: "GET",
      url: `/v1/runs/${runBody.taskId}/events`,
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(sse.statusCode).toBe(200);
    expect(sse.body).toContain("event: snapshot");
    expect(sse.body).toContain("event: run.settled");
    expect(sse.body).toContain("Verified end-to-end!");

    // Digest-pinned tool approval test
    const client = await runtime.pool.connect();
    let reviewId = "";
    let requestDigestVal = "";
    try {
      await client.query("BEGIN");
      const reviewStore = new ToolReviewStore(runtime.pool, runtime.schema);
      const createdReview = await reviewStore.createOrLoadReview(client, {
        organizationId: task.organization_id,
        taskId: del.childTaskId,
        rootTaskId: task.root_task_id,
        operationId: `${del.childTaskId}:tool:0`,
        toolName: "crm.update",
        bindingDigest: "b".repeat(64),
        arguments: { id: "c_1", status: "active" },
        awakeableId: "awk_dummy",
      });
      await client.query("COMMIT");
      reviewId = createdReview.id;
      requestDigestVal = createdReview.requestDigest;
    } finally {
      client.release();
    }

    const wrongDigest = await app.inject({
      method: "POST",
      url: `/v1/reviews/${reviewId}/decide`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { decision: "approved", expectedRequestDigest: "0".repeat(64) },
    });
    expect(wrongDigest.statusCode).toBe(409);

    const rightDigest = await app.inject({
      method: "POST",
      url: `/v1/reviews/${reviewId}/decide`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: { decision: "approved", expectedRequestDigest: requestDigestVal, note: "LGTM" },
    });
    expect(rightDigest.statusCode).toBe(200);
    expect(rightDigest.json().state).toBe("approved");

    // Concurrent workspace runs succeed simultaneously without blocking
    const concurrentRuns = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        app.inject({
          method: "POST",
          url: "/v1/runs",
          headers: { authorization: `Bearer ${apiKey}` },
          payload: { agentId: createdAgent.agent.id, input: `Parallel prompt ${idx}` },
        }),
      ),
    );
    expect(concurrentRuns.every((r) => r.statusCode === 202)).toBe(true);
  }, 30_000);
});
