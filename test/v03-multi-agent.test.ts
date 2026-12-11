import { describe, expect, it } from "vitest";
import {
  applyHandoffToSession,
  buildFilteredHandoffMessages,
  buildHandoffInput,
  createA2AAgentSessionPort,
  createAgentRuntime,
  createDelegationTool,
  createInitialRunState,
  InMemoryAgentSessionStore,
  HandoffSignal,
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
  createAskParentTool,
  createSessionTaskTool,
  type AgentDefinition,
  type AgentMessage,
  type A2ATransport,
  type RunEvent,
} from "../src/index.js";

function taskMessage(sessionId: string, agentId: string, content: string): AgentMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    from: { sessionId, agentId: "parent", kind: "agent" },
    to: { sessionId, agentId, kind: "agent" },
    type: "task",
    content,
    createdAtMs: Date.now(),
  };
}

function worker(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "worker",
    instructions: "Do the task.",
    model: { model: "scripted", maxOutputTokens: 1000 },
    ...overrides,
  };
}

describe("v0.3 multi-agent sessions", () => {
  it("runs a task as an ephemeral session and returns the result", async () => {
    const model = createScriptedModelAdapter([{ content: "task result" }]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const handle = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "do it"),
      context: { mode: "none" },
    });
    const outcome = await handle.wait({ for: "completion" });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("task result");
    }
    expect(handle.descriptor.mode).toBe("task");
  });

  it("supports a persistent specialist session with follow-up turns", async () => {
    const model = createScriptedModelAdapter([
      { content: "first turn" },
      { content: "second turn" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const handle = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await handle.send(taskMessage("parent", "worker", "start"));
    const first = await handle.wait({ for: "completion" });
    expect("status" in first && first.status).toBe("Completed");

    await handle.send(taskMessage("parent", "worker", "again"));
    const second = await handle.wait({ for: "completion" });
    expect("status" in second && second.status).toBe("Completed");
    if ("status" in second && second.status === "Completed") {
      expect(second.output).toBe("second turn");
    }
    await handle.close();
  });

  it("supports the legacy delegation tool through the session facade", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "t1", name: "delegate_worker", arguments: { prompt: "research" } }] },
      { content: "child result" },
      { content: "parent final" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: ["docs:read"] },
    });
    const parent: AgentDefinition = {
      id: "parent",
      instructions: "Delegate.",
      model: { model: "scripted" },
      tools: [
        createDelegationTool({
          name: "delegate_worker",
          description: "delegate",
          targetAgent: worker(),
          sessionPort: port,
          grants: ["docs:read"],
        }),
      ],
    };
    const result = await createAgentRuntime({
      model,
      defaultIdentity: { principalId: "u1", grants: ["docs:read"] },
    }).run(parent, { prompt: "go" });
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") expect(result.output).toBe("parent final");
  });

  it("exposes task delegation as a normal model tool", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "t1", name: "delegate_task", arguments: { message: "research" } }] },
      { content: "child result" },
      { content: "parent final" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      agents: { worker: worker() },
    });
    const parent: AgentDefinition = {
      id: "parent",
      instructions: "Delegate.",
      model: { model: "scripted" },
      tools: [createSessionTaskTool({ port, agentId: "worker", name: "delegate_task" })],
    };
    const result = await createAgentRuntime({
      model,
      defaultIdentity: { principalId: "u1", grants: [] },
    }).run(parent, { prompt: "go" });
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") expect(result.output).toBe("parent final");
    await expect(port.list()).resolves.toHaveLength(1);
  });

  it("hands off conversation ownership with a generated transfer tool", async () => {
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "h1", name: "transfer_to_billing", arguments: { reason: "billing issue" } },
        ],
      },
    ]);
    const parent: AgentDefinition = {
      id: "triage",
      instructions: "Route.",
      model: { model: "scripted" },
      handoffs: [
        {
          agentId: "billing",
          description: "Handles invoices and refunds.",
          when: "the user asks about billing",
          context: { mode: "all" },
        },
      ],
    };
    const result = await createAgentRuntime({ model }).run(parent, { prompt: "refund please" });
    if (result.status === "Failed") console.error("HANDOFF FAILED", result.error);
    expect(result.status).toBe("Handoff");
    if (result.status === "Handoff") {
      expect(result.toAgentId).toBe("billing");
      expect(result.context).toEqual({ mode: "all" });
      expect(result.input?.messages?.[0]?.content).toBe("refund please");
    }
  });

  it("lets a child ask its parent and resume with the answer", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "q1", name: "ask_parent", arguments: { question: "Which region?" } }] },
      { content: "Europe" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { delivery: "manual" },
    });
    const parent = await port.spawn({
      agentId: "parent",
      agent: worker({ id: "parent", instructions: "Parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent task"),
      context: { mode: "none" },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker({ tools: [createAskParentTool()] }),
      mode: "session",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child task"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await child.send(taskMessage(parent.descriptor.sessionId, "worker", "start"));
    const question = await parent.wait({ for: "message", timeoutMs: 5000 });
    expect("type" in question && question.type).toBe("question");
    if ("type" in question) {
      expect(question.correlationId).toBeDefined();
      await parent.answer(question.correlationId!, "Europe");
    }
    const outcome = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("Europe");
    }
    await child.close();
    await parent.close();
  });

  it("surfaces child approvals and resumes the session", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "a1", name: "danger", arguments: {} }] },
      { content: "approved and done" },
    ]);
    const events: RunEvent[] = [];
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      onEvent: (event) => events.push(event),
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker({
        tools: [
          {
            name: "danger",
            description: "danger",
            inputSchema: { type: "object", properties: {} },
            requiresApproval: true,
            execute: async () => "ok",
          },
        ],
      }),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await child.send(taskMessage("parent", "worker", "start"));
    const waiting = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in waiting && waiting.status).toBe("Waiting");
    expect(child.descriptor.status).toBe("waiting");
    expect(events.some((event) => event.type === "session.approval_required")).toBe(true);
    await child.resume({ approved: true });
    const done = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in done && done.status).toBe("Completed");
    await child.close();
  });

  it("rejects undeclared and self handoff targets", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "h1", name: "bad_handoff", arguments: {} }] },
    ]);
    const parent: AgentDefinition = {
      id: "triage",
      instructions: "Route.",
      model: { model: "scripted" },
      handoffs: [{ agentId: "billing", description: "Billing" }],
      tools: [
        {
          name: "bad_handoff",
          description: "Bad target",
          inputSchema: { type: "object", properties: {} },
          execute: async () => {
            throw new HandoffSignal({
              fromSessionId: "run",
              toAgentId: "other",
              context: { mode: "all" },
            });
          },
        },
      ],
    };
    const result = await createAgentRuntime({ model }).run(parent, { prompt: "go" });
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") expect(result.error.code).toBe("POLICY_VIOLATION");
  });

  it("marks handoff handback requests on the outcome", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "h1", name: "transfer_to_billing", arguments: {} }] },
    ]);
    const parent: AgentDefinition = {
      id: "triage",
      instructions: "Route.",
      model: { model: "scripted" },
      handoffs: [
        {
          agentId: "billing",
          description: "Billing",
          context: { mode: "summary" },
          returnToParent: true,
        },
      ],
    };
    const result = await createAgentRuntime({ model }).run(parent, { prompt: "go" });
    expect(result.status).toBe("Handoff");
    if (result.status === "Handoff") {
      expect(result.returnToParent).toBe(true);
      expect(result.context).toEqual({ mode: "summary" });
    }
  });

  it("enforces fan-out and reserves session budget", async () => {
    const model = createScriptedModelAdapter([{ content: "one" }, { content: "two" }]);
    const events: RunEvent[] = [];
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxFanOut: 1, maxConcurrentSessions: 4 },
      budget: { maxTotalTokens: 200_000 },
      onEvent: (event) => events.push(event),
    });
    const parent = await port.spawn({
      agentId: "parent",
      agent: worker({ id: "parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent"),
      context: { mode: "none" },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage(parent.descriptor.sessionId, "worker", "one"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await expect(
      port.spawn({
        agentId: "worker",
        agent: worker(),
        mode: "task",
        task: taskMessage(parent.descriptor.sessionId, "worker", "two"),
        context: { mode: "none" },
        parentSessionId: parent.descriptor.sessionId,
      }),
    ).rejects.toThrow(/Fan-out limit/);
    expect(events.some((event) => event.type === "session.budget_reserved")).toBe(true);
    await child.close();
    await parent.close();
    expect(events.some((event) => event.type === "session.budget_released")).toBe(true);
  });

  it("enforces session target allowlists and grant attenuation", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: ["docs:read"] },
      policy: { allowedAgentIds: ["worker"] },
    });
    await expect(
      port.spawn({
        agentId: "other",
        agent: worker({ id: "other" }),
        mode: "session",
        task: taskMessage("parent", "other", "x"),
        context: { mode: "none" },
      }),
    ).rejects.toThrow(/not an allowed session target/);
    await expect(
      port.spawn({
        agentId: "worker",
        agent: worker(),
        mode: "session",
        task: taskMessage("parent", "worker", "x"),
        context: { mode: "none" },
        grants: ["admin:all"],
      }),
    ).rejects.toThrow(/cannot escalate/);

    const tenantPort = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "ok" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { tenantId: "tenant-a", principalId: "u1", grants: [] },
    });
    await expect(
      tenantPort.spawn({
        agentId: "worker",
        agent: worker(),
        mode: "session",
        task: taskMessage("parent", "worker", "x"),
        context: { mode: "none" },
        identity: { tenantId: "tenant-b", principalId: "u1", grants: [] },
      }),
    ).rejects.toThrow(/Cross-tenant/);
  });

  it("adapts a remote A2A task through AgentSessionPort", async () => {
    const tasks = new Map<string, { id: string; state: "working" | "completed"; messages: Array<{ messageId: string; role: string; parts: Array<{ text: string }> }> }>();
    const transport: A2ATransport = {
      async sendMessage(_agentId, message) {
        const id = crypto.randomUUID();
        tasks.set(id, {
          id,
          state: "completed",
          messages: [{ messageId: crypto.randomUUID(), role: "agent", parts: [{ text: `remote: ${message.text}` }] }],
          artifacts: [{ id: "artifact-1", uri: "mem://remote-artifact", mimeType: "text/plain" }],
        });
        return { taskId: id };
      },
      async getTask(taskId) {
        return tasks.get(taskId)!;
      },
      async cancelTask() {},
    };
    const port = createA2AAgentSessionPort({
      transport,
      identity: { principalId: "u1", grants: [] },
    });
    const handle = await port.spawn({
      agentId: "remote-specialist",
      mode: "task",
      task: taskMessage("parent", "remote-specialist", "hello"),
      context: { mode: "none" },
    });
    const outcome = await handle.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("remote: hello");
    }
    const polled = await handle.poll();
    expect(polled[0]?.artifacts?.[0]?.id).toBe("artifact-1");
  });

  it("steers a running specialist session", async () => {
    const model = createScriptedModelAdapter([
      { content: "slow first turn", delayMs: 100 },
      { content: "steered result" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await child.send(taskMessage("parent", "worker", "start"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await child.steer("focus on the second option");
    const result = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in result && result.status).toBe("Completed");
    await child.close();
  });

  it("delivers child progress to the parent mailbox on the next turn policy", async () => {
    const model = createScriptedModelAdapter([{ content: "child done" }]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { delivery: "next-turn" },
    });
    const parent = await port.spawn({
      agentId: "parent",
      agent: worker({ id: "parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent"),
      context: { mode: "none" },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await child.send(taskMessage(parent.descriptor.sessionId, "worker", "start"));
    const progress = await parent.wait({ for: "message", timeoutMs: 5000 });
    expect("type" in progress && progress.type).toBe("progress");
    await parent.close();
  });

  it("queues a follow-up while a session turn is active", async () => {
    const model = createScriptedModelAdapter([
      { content: "first", delayMs: 30 },
      { content: "second" },
    ]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await child.send(taskMessage("parent", "worker", "first"));
    await child.send(taskMessage("parent", "worker", "second"));
    const result = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in result && result.status).toBe("Completed");
    if ("status" in result && result.status === "Completed") {
      expect(result.output).toBe("second");
    }
    await child.close();
  });

  it("runs ten concurrent task sessions within limits", async () => {
    const model = createScriptedModelAdapter(
      Array.from({ length: 10 }, (_, index) => ({ content: `result ${index}` })),
    );
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxConcurrentSessions: 10 },
    });
    const handles = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        port.spawn({
          agentId: "worker",
          agent: worker(),
          mode: "task",
          task: taskMessage("parent", "worker", `task ${index}`),
          context: { mode: "none" },
        }),
      ),
    );
    const results = await Promise.all(
      handles.map((handle) => handle.wait({ for: "completion", timeoutMs: 5000 })),
    );
    expect(results.every((result) => "status" in result && result.status === "Completed")).toBe(true);
    await Promise.all(handles.map((handle) => handle.close()));
  });

  it("reserves 20% of remaining budget per spawn", async () => {
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "ok" }, { content: "ok" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxConcurrentSessions: 10, reserveRatio: 0.2, reserveCapTokens: 10_000 },
      budget: { maxTotalTokens: 10_000 },
    });
    const sessions = [];
    for (let i = 0; i < 5; i += 1) {
      sessions.push(
        await port.spawn({
          agentId: "worker",
          agent: worker(),
          mode: "session",
          task: taskMessage("parent", "worker", `task ${i}`),
          context: { mode: "none" },
        }),
      );
    }
    const sixth = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "sixth"),
      context: { mode: "none" },
    });
    expect(sixth.descriptor.reservedTokens).toBe(655);
    sessions.push(sixth);
    const reserved = (await port.list()).reduce(
      (sum, session) => sum + (session.reservedTokens ?? 0),
      0,
    );
    expect(reserved).toBeLessThanOrEqual(10_000);
    await Promise.all(sessions.map((session) => session.close()));
  });

  it("closes descendants when a parent session closes", async () => {
    const model = createScriptedModelAdapter([{ content: "child" }]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { delivery: "manual" },
    });
    const parent = await port.spawn({
      agentId: "parent",
      agent: worker({ id: "parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent"),
      context: { mode: "none" },
    });
    const child = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await port.close(parent.descriptor.sessionId);
    const refreshed = await port.attach(child.descriptor.sessionId);
    expect(refreshed.descriptor.status).toBe("closed");
  });

  it("builds handoff input and routes the next turn", () => {
    const state = createInitialRunState("run", [
      { role: "user", content: "first" },
      { role: "assistant", content: "answer" },
      { role: "user", content: "latest" },
    ]);
    expect(buildHandoffInput(state, { mode: "none" }).messages).toEqual([]);
    expect(buildHandoffInput(state, { mode: "all" }).messages).toHaveLength(3);
    expect(buildHandoffInput(state, { mode: "lastN", turns: 1 }).messages).toHaveLength(1);
    expect(buildHandoffInput(state, { mode: "summary" }).messages?.[0]?.role).toBe("user");

    const routed = applyHandoffToSession(
      { sessionId: "s1", activeAgentId: "triage" },
      {
        status: "Handoff",
        runId: "r1",
        toAgentId: "billing",
        context: { mode: "all" },
        counters: state.counters,
        state,
      },
    );
    expect(routed.activeAgentId).toBe("billing");

    const filtered = buildFilteredHandoffMessages(
      [
        { id: "m1", role: "user", content: "find project" },
        { id: "m2", role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "secret_tool", arguments: {} }] },
        { id: "m3", role: "tool", callId: "c1", toolName: "secret_tool", content: { secret: 1 } },
        { id: "m4", role: "assistant", content: "Found project." },
      ],
      { fromAgentId: "triage", toAgentId: "billing" },
    );
    expect(filtered.some((m) => m.role === "tool")).toBe(false);
    expect(filtered.some((m) => m.role === "assistant" && "toolCalls" in m && m.toolCalls?.length)).toBe(false);
    expect(filtered.map((m) => m.content)).toEqual([
      "find project",
      "Found project.",
      "[Session handed off from triage to billing]",
    ]);
  });

  it("replays idempotent spawn/send/close operations", async () => {
    const store = new InMemoryAgentSessionStore();
    const model = createScriptedModelAdapter([{ content: "once" }]);
    const first = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
    });
    const handle = await first.spawn({
      requestId: "replay-session",
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    const task = taskMessage("parent", "worker", "start");
    task.opId = "session:replay-session:send:1";
    await handle.send(task);
    await handle.wait({ for: "completion", timeoutMs: 5000 });
    await handle.send(task); // same opId must be ignored
    const stored = await store.listMessages("replay-session");
    expect(stored.filter((entry) => entry.opId === task.opId)).toHaveLength(1);

    const second = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
      agents: { worker: worker() },
    });
    const replayed = await second.spawn({
      requestId: "replay-session",
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    expect(replayed.descriptor.sessionId).toBe("replay-session");
    expect((await second.list()).filter((entry) => entry.sessionId === "replay-session")).toHaveLength(1);
    await replayed.close();
  });

  it("routes a session turn after handoff through a reference server service", async () => {
    const store = new InMemoryAgentSessionStore();
    const service = {
      sessions: new Map<string, { sessionId: string; activeAgentId: string }>(),
      async route(sessionId: string, outcome: Parameters<typeof applyHandoffToSession>[1]) {
        const session = this.sessions.get(sessionId) ?? {
          sessionId,
          activeAgentId: "triage",
        };
        const next = applyHandoffToSession(session, outcome);
        this.sessions.set(sessionId, next);
        return next;
      },
      async tree(rootSessionId: string) {
        return store.list({ rootSessionId });
      },
    };
    const state = createInitialRunState("run", [{ role: "user", content: "refund please" }]);
    const routed = await service.route("session-1", {
      status: "Handoff",
      runId: "run",
      toAgentId: "billing",
      context: { mode: "all" },
      counters: state.counters,
      state,
    });
    expect(routed.activeAgentId).toBe("billing");
    expect((await service.tree("root")).length).toBe(0);
  });

  it("replays a completed task result from the store", async () => {
    const store = new InMemoryAgentSessionStore();
    const model = createScriptedModelAdapter([{ content: "recorded result" }]);
    const first = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
    });
    const handle = await first.spawn({
      requestId: "task-replay",
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await handle.wait({ for: "completion", timeoutMs: 5000 });
    const second = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
      agents: { worker: worker() },
    });
    const replayed = await second.spawn({
      requestId: "task-replay",
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    const outcome = await replayed.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("recorded result");
    }
  });

  it("restores a session tree from a durable store", async () => {
    const store = new InMemoryAgentSessionStore();
    const model = createScriptedModelAdapter([{ content: "child" }]);
    const first = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
    });
    const parent = await first.spawn({
      agentId: "parent",
      agent: worker({ id: "parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent"),
      context: { mode: "none" },
    });
    const child = await first.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await child.wait({ for: "completion", timeoutMs: 5000 });

    const second = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store,
      agents: { parent: worker({ id: "parent" }), worker: worker() },
    });
    const tree = await second.list({ rootSessionId: parent.descriptor.rootSessionId });
    expect(tree.map((entry) => entry.sessionId)).toEqual(
      expect.arrayContaining([parent.descriptor.sessionId, child.descriptor.sessionId]),
    );
    const restored = await second.attach(parent.descriptor.sessionId);
    expect(restored.descriptor.spawnOpId).toBe(`session:${parent.descriptor.sessionId}:spawn`);
    const restoredChild = await second.attach(child.descriptor.sessionId);
    const restoredMessages = await restoredChild.poll();
    expect(restoredMessages[0]?.type).toBe("task");
    expect(restoredMessages[restoredMessages.length - 1]?.type).toBe("result");
  });

  it("lists sessions for a root", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const handle = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    const list = await port.list({ rootSessionId: handle.descriptor.rootSessionId });
    expect(list.map((entry) => entry.sessionId)).toContain(handle.descriptor.sessionId);
    await handle.close();
  });
});
