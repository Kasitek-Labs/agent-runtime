import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHandoffInput,
  ConversationRouter,
  createAgentRuntime,
  createInitialRunState,
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  projectSessionTree,
  waitForSessions,
  type AgentDefinition,
  type AgentMessage,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";
import {
  FileAgentSessionStore,
  FileConversationStore,
} from "../src/node/adapters/session/file-store.js";

const tempDirs: string[] = [];

async function tempFile(name = "sessions.json"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kasitek-session-file-"));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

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

describe("durable agent sessions", () => {
  it("restores a completed session and its mailbox from a file-backed store", async () => {
    const filePath = await tempFile();
    const firstStore = new FileAgentSessionStore(filePath);
    const first = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "durable result" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: firstStore,
    });
    const handle = await first.spawn({
      requestId: "durable-task",
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "persist me"),
      context: { mode: "none" },
    });
    const outcome = await handle.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("durable result");
    }

    const onDisk = JSON.parse(await readFile(filePath, "utf8")) as {
      sessions: Record<string, { status: string }>;
      messages: Record<string, unknown[]>;
      states: Record<string, unknown>;
    };
    expect(onDisk.sessions["durable-task"]?.status).toBe("completed");
    expect(onDisk.messages["durable-task"]?.length).toBeGreaterThanOrEqual(2);
    expect(onDisk.states["durable-task"]).toBeDefined();

    const secondStore = new FileAgentSessionStore(filePath);
    const second = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "should not be called" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: secondStore,
      agents: { worker: worker() },
    });
    const restored = await second.attach("durable-task");
    expect(restored.descriptor.status).toBe("completed");

    const replayed = await restored.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in replayed && replayed.status).toBe("Completed");
    if ("status" in replayed && replayed.status === "Completed") {
      expect(replayed.output).toBe("durable result");
    }
    const messages = await restored.poll();
    expect(messages[0]?.type).toBe("task");
    expect(messages[messages.length - 1]?.type).toBe("result");
  });

  it("restores a parent/child session tree from a fresh file-backed store", async () => {
    const filePath = await tempFile();
    const firstStore = new FileAgentSessionStore(filePath);
    const agents = {
      parent: worker({ id: "parent" }),
      worker: worker(),
    };
    const first = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "child result" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: firstStore,
      agents,
    });
    const parent = await first.spawn({
      requestId: "tree-parent",
      agentId: "parent",
      agent: agents.parent,
      mode: "session",
      task: taskMessage("root", "parent", "parent task"),
      context: { mode: "none" },
    });
    const child = await first.spawn({
      requestId: "tree-child",
      agentId: "worker",
      agent: agents.worker,
      mode: "task",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child task"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    const outcome = await child.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");

    const secondStore = new FileAgentSessionStore(filePath);
    const second = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "must not run" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: secondStore,
      agents,
    });
    const tree = await second.list({ rootSessionId: "tree-parent" });
    expect(tree.map((entry) => entry.sessionId).sort()).toEqual(["tree-child", "tree-parent"]);
    const children = await second.list({ parentSessionId: "tree-parent" });
    expect(children.map((entry) => entry.sessionId)).toEqual(["tree-child"]);

    const restoredChild = await second.attach("tree-child");
    expect(restoredChild.descriptor.rootSessionId).toBe("tree-parent");
    expect(restoredChild.descriptor.parentSessionId).toBe("tree-parent");
    expect(restoredChild.descriptor.status).toBe("completed");
    const messages = await restoredChild.poll();
    expect(messages.map((entry) => entry.type)).toEqual(["task", "result"]);
    expect(messages[0]?.content).toBe("child task");
    expect(messages[1]?.content).toBe("child result");
    expect(messages.map((entry) => entry.sequence)).toEqual([1, 2]);

    const childState = await secondStore.loadState("tree-child");
    expect(childState?.runId).toBe(restoredChild.descriptor.runId);
    expect(childState?.status).toBe("Completed");
    expect(childState?.finalOutput).toBe("child result");

    const restoredParent = await second.attach("tree-parent");
    expect(restoredParent.descriptor.rootSessionId).toBe("tree-parent");
    expect(restoredParent.descriptor.status).toBe("created");
    const parentMessages = await restoredParent.poll();
    expect(parentMessages[0]?.type).toBe("task");
    expect(parentMessages[0]?.content).toBe("parent task");
  });

  it("persists conversation active-agent routing across router instances", async () => {
    const filePath = await tempFile();
    const state = createInitialRunState("run-route", [
      { role: "user", content: "I need a refund" },
    ]);
    const firstRouter = new ConversationRouter({
      store: new FileConversationStore(filePath),
    });
    const created = await firstRouter.create({
      conversationId: "conversation-1",
      activeAgentId: "triage",
    });
    const routed = await firstRouter.route("conversation-1", {
      status: "Handoff",
      runId: "run-route",
      toAgentId: "billing",
      context: { mode: "all" },
      counters: state.counters,
      state,
    });
    expect(routed.activeAgentId).toBe("billing");

    const secondRouter = new ConversationRouter({
      store: new FileConversationStore(filePath),
    });
    expect(await secondRouter.activeAgent("conversation-1")).toBe("billing");
    const restored = await secondRouter.get("conversation-1");
    expect(restored?.createdAtMs).toBe(created.createdAtMs);
    expect(restored?.updatedAtMs).toBeGreaterThanOrEqual(created.createdAtMs);
  });

  it("restarts after a simulated crash and replays the committed model step", async () => {
    const filePath = await tempFile();
    let toolCalls = 0;
    const lookup: ToolDefinition = {
      name: "lookup_menu",
      description: "lookup",
      inputSchema: {
        type: "object",
        properties: { partySize: { type: "integer" } },
      },
      execute: async (args) => {
        toolCalls += 1;
        return { platters: 2, partySize: args.partySize };
      },
    };
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "c1",
            name: "lookup_menu",
            arguments: { partySize: 8 },
          },
        ],
      },
      { content: "Confirmed 2 platters for 8." },
    ]);
    const replay = createReplayTestAdapter();
    const agent = worker({ tools: [lookup] });
    let crashedRunId: string | undefined;
    let armed = false;
    const first = createLocalAgentSessionPort({
      model,
      executionAdapter: replay,
      identity: { principalId: "u1", grants: [] },
      store: new FileAgentSessionStore(filePath),
      agents: { worker: agent },
      onEvent: (event) => {
        if (event.type === "run.started" && !armed) {
          armed = true;
          crashedRunId = event.runId;
          replay.setCrashAfterCommit(`${event.runId}:t1:model`);
        }
      },
    });
    const handle = await first.spawn({
      requestId: "crash-session",
      agentId: "worker",
      agent,
      mode: "task",
      task: taskMessage("parent", "worker", "Platters for 8?"),
      context: { mode: "none" },
    });
    const crashed = await handle.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in crashed && crashed.status).toBe("Paused");
    expect(handle.descriptor.status).toBe("paused");
    expect(handle.descriptor.crashedOpId).toBe(`${crashedRunId}:t1:model`);
    expect(model.calls.length).toBe(1);
    expect(toolCalls).toBe(0);
    expect(replay.hasCommitted(`${crashedRunId}:t1:model`)).toBe(true);

    replay.setCrashAfterCommit(undefined);
    const second = createLocalAgentSessionPort({
      model,
      executionAdapter: replay,
      identity: { principalId: "u1", grants: [] },
      store: new FileAgentSessionStore(filePath),
      agents: { worker: agent },
    });
    const restored = await second.attach("crash-session");
    expect(restored.descriptor.status).toBe("paused");
    expect(restored.descriptor.restartCount ?? 0).toBe(0);
    await restored.restart();
    const recovered = await restored.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in recovered && recovered.status).toBe("Completed");
    if ("status" in recovered && recovered.status === "Completed") {
      expect(recovered.output).toBe("Confirmed 2 platters for 8.");
    }
    expect(restored.descriptor.restartCount).toBe(1);
    expect(model.calls.length).toBe(2);
    expect(replay.replayedOpIds).toContain(`${crashedRunId}:t1:model`);
    expect(toolCalls).toBe(1);
  });
});

describe("session hardening", () => {
  it("routes the next turn to the handoff target and back to the parent", async () => {
    const filePath = await tempFile();
    const router = new ConversationRouter({
      store: new FileConversationStore(filePath),
    });
    await router.create({
      conversationId: "conversation-route",
      activeAgentId: "triage",
      parentAgentId: "supervisor",
    });
    const state = createInitialRunState("run-route", [
      { role: "user", content: "I need a refund" },
    ]);
    const routed = await router.route("conversation-route", {
      status: "Handoff",
      runId: "run-route",
      toAgentId: "billing",
      context: { mode: "all" },
      counters: state.counters,
      state,
    });
    expect(routed.activeAgentId).toBe("billing");

    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "billing handled it" }]),
    });
    const nextTurn = await runtime.run(
      {
        id: routed.activeAgentId,
        instructions: "Handle the routed conversation.",
        model: { model: "scripted" },
      },
      { prompt: "continue" },
    );
    expect(nextTurn.status).toBe("Completed");
    if (nextTurn.status === "Completed") {
      expect(nextTurn.output).toBe("billing handled it");
    }

    const handback = await router.route("conversation-route", {
      status: "Handoff",
      runId: "run-handback",
      toAgentId: "billing",
      returnToParent: true,
      context: { mode: "summary" },
      counters: state.counters,
      state,
    });
    expect(handback.activeAgentId).toBe("supervisor");
  });

  it("summarizes an all-context handoff when the conversation is too large", () => {
    const state = createInitialRunState(
      "run-context",
      Array.from({ length: 6 }, (_, index) => ({
        role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `message ${index} ${"detail ".repeat(200)}`,
      })),
    );
    const full = buildHandoffInput(state, { mode: "all" });
    expect(full.messages).toHaveLength(6);
    const summarized = buildHandoffInput(state, { mode: "all" }, { maxTokens: 10 });
    expect(summarized.messages).toHaveLength(1);
    expect(summarized.messages?.[0]?.content).toContain("Conversation handed off");
  });

  it("projects the session tree from lifecycle events", async () => {
    const events: RunEvent[] = [];
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "child done" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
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
      task: taskMessage(parent.descriptor.sessionId, "worker", "child"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await child.wait({ for: "completion", timeoutMs: 5000 });

    const tree = projectSessionTree(events);
    expect(tree.roots().map((node) => node.sessionId)).toContain(parent.descriptor.sessionId);
    expect(tree.children(parent.descriptor.sessionId).map((node) => node.sessionId)).toContain(
      child.descriptor.sessionId,
    );
    expect(tree.get(child.descriptor.sessionId)?.status).toBe("completed");
    await parent.close();
  });

  it("keeps mailbox sequence numbers monotonic and rejects sends after close", async () => {
    const filePath = await tempFile();
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "done" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: new FileAgentSessionStore(filePath),
    });
    const handle = await port.spawn({
      requestId: "sequence-session",
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await handle.wait({ for: "completion", timeoutMs: 5000 });
    const restored = await createLocalAgentSessionPort({
      model: createScriptedModelAdapter([]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      store: new FileAgentSessionStore(filePath),
      agents: { worker: worker() },
    }).attach("sequence-session");
    const messages = await restored.poll();
    expect(messages.map((entry) => entry.sequence)).toEqual([1, 2]);
    await restored.close();
    await restored.close();
    await expect(
      restored.send(taskMessage("parent", "worker", "again")),
    ).rejects.toThrow(/closed/);
  });

  it("delivers child progress as an interrupt to an active parent turn", async () => {
    const noop: ToolDefinition = {
      name: "noop",
      description: "noop",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "ok",
    };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "rc1", name: "run_child", arguments: {} }] },
      { toolCalls: [{ callId: "n1", name: "noop", arguments: {} }] },
      { content: "child done" },
      { content: "parent final" },
    ]);
    const events: RunEvent[] = [];
    let parentSessionId = "";
    let childAgentId = "worker";
    const port = createLocalAgentSessionPort({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { delivery: "interrupt" },
      onEvent: (event) => events.push(event),
    });
    const childAgent = worker({ id: childAgentId, tools: [noop] });
    const runChild: ToolDefinition = {
      name: "run_child",
      description: "run a child task",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const child = await port.spawn({
          agentId: childAgentId,
          agent: childAgent,
          mode: "task",
          task: taskMessage(parentSessionId, childAgentId, "child task"),
          context: { mode: "none" },
          parentSessionId,
        });
        const outcome = await child.wait({ for: "completion", timeoutMs: 5000 });
        return { status: outcome.status };
      },
    };
    const parentAgent = worker({ id: "parent", tools: [runChild] });
    const parent = await port.spawn({
      requestId: "interrupt-parent",
      agentId: "parent",
      agent: parentAgent,
      mode: "session",
      task: taskMessage("root", "parent", "parent task"),
      context: { mode: "none" },
    });
    parentSessionId = parent.descriptor.sessionId;
    await parent.send(taskMessage("root", "parent", "start"));
    const outcome = await parent.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in outcome && outcome.status).toBe("Completed");
    if ("status" in outcome && outcome.status === "Completed") {
      expect(outcome.output).toBe("parent final");
    }
    expect(model.calls.length).toBe(4);
    const lastRequest = model.calls[model.calls.length - 1]!;
    const steerTexts = lastRequest.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content);
    expect(steerTexts.some((text) => text.includes("turn 1 started"))).toBe(true);
    expect(steerTexts.some((text) => text.includes("turn 2 started"))).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "session.progress" &&
          event.sessionId === parentSessionId,
      ),
    ).toBe(true);
  });

  it("rejects over-budget parallel spawns without exceeding the reservation", async () => {
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxConcurrentSessions: 100 },
      budget: { maxTotalTokens: 1_000 },
    });
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, index) =>
        port.spawn({
          agentId: "worker",
          agent: worker(),
          mode: "session",
          task: taskMessage("parent", "worker", `task ${index}`),
          context: { mode: "none" },
        }),
      ),
    );
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof port.spawn>>> =>
        result.status === "fulfilled",
    );
    expect(fulfilled.length).toBeGreaterThan(1);
    expect(fulfilled.length).toBeLessThan(40);
    expect(
      results
        .filter((result) => result.status === "rejected")
        .every((result) => /budget reservation/.test(String(result.reason))),
    ).toBe(true);
    const sessions = await port.list();
    const reserved = sessions.reduce((sum, session) => sum + (session.reservedTokens ?? 0), 0);
    expect(reserved).toBeLessThanOrEqual(1_000);
    expect(Math.max(...sessions.map((session) => session.reservedTokens ?? 0))).toBe(200);
    await Promise.all(fulfilled.map((result) => result.value.close()));
  });

  it("returns a structured failure and a cancellation outcome for tasks", async () => {
    const failing = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const failedHandle = await failing.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "fail"),
      context: { mode: "none" },
    });
    const failed = await failedHandle.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in failed && failed.status).toBe("Failed");

    const slow = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "slow", delayMs: 200 }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    const cancelledHandle = await slow.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "cancel me"),
      context: { mode: "none" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await cancelledHandle.cancel("stop");
    const cancelled = await cancelledHandle.wait({ for: "completion", timeoutMs: 5000 });
    expect("status" in cancelled && cancelled.status).toBe("Cancelled");
  });

  it("enforces message-size and mailbox limits", async () => {
    const messagePort = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxMessageBytes: 12 },
    });
    const messageHandle = await messagePort.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "session",
      task: taskMessage("parent", "worker", "start"),
      context: { mode: "none" },
    });
    await expect(
      messageHandle.send(taskMessage("parent", "worker", "this is too long")),
    ).rejects.toThrow(/exceeds 12 bytes/);

    const events: RunEvent[] = [];
    const noop: ToolDefinition = {
      name: "noop",
      description: "noop",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "ok",
    };
    const mailboxPort = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "n1", name: "noop", arguments: {} }] },
        { content: "done" },
      ]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxMailbox: 1 },
      onEvent: (event) => events.push(event),
    });
    const parent = await mailboxPort.spawn({
      agentId: "parent",
      agent: worker({ id: "parent" }),
      mode: "session",
      task: taskMessage("root", "parent", "parent"),
      context: { mode: "none" },
    });
    const child = await mailboxPort.spawn({
      agentId: "worker",
      agent: worker({ tools: [noop] }),
      mode: "task",
      task: taskMessage(parent.descriptor.sessionId, "worker", "child"),
      context: { mode: "none" },
      parentSessionId: parent.descriptor.sessionId,
    });
    await child.wait({ for: "completion", timeoutMs: 5000 });
    const full = events.find(
      (event) => event.type === "session.error" && /Mailbox/.test(event.message),
    );
    expect(full).toBeDefined();
    await parent.close();
  });

  it("joins parallel task sessions with all/any semantics", async () => {
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([{ content: "one" }, { content: "two" }]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
      policy: { maxConcurrentSessions: 4 },
    });
    const first = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "one"),
      context: { mode: "none" },
    });
    const second = await port.spawn({
      agentId: "worker",
      agent: worker(),
      mode: "task",
      task: taskMessage("parent", "worker", "two"),
      context: { mode: "none" },
    });
    const all = await waitForSessions([first, second], "all", {
      for: "completion",
      timeoutMs: 5000,
    });
    expect(all.every((result) => "status" in result && result.status === "Completed")).toBe(true);
    const any = await waitForSessions([first, second], "any", {
      for: "completion",
      timeoutMs: 5000,
    });
    expect(any).toHaveLength(1);
    await Promise.all([first.close(), second.close()]);
  });

  it("rejects cross-principal targets unless policy allows them", async () => {
    const port = createLocalAgentSessionPort({
      model: createScriptedModelAdapter([]),
      executionAdapter: createLocalExecutionAdapter(),
      identity: { principalId: "u1", grants: [] },
    });
    await expect(
      port.spawn({
        agentId: "worker",
        agent: worker(),
        mode: "session",
        task: taskMessage("parent", "worker", "x"),
        context: { mode: "none" },
        identity: { principalId: "u2", grants: [] },
      }),
    ).rejects.toThrow(/Cross-principal/);
  });
});
