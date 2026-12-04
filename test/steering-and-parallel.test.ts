import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  type AgentDefinition,
  type ApprovalRequest,
  type ExecutionAdapter,
  type ExecutionStepContext,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

describe("Mid-run steering, follow-up queue, and bounded parallel tool execution", () => {
  it("steers mid-turn during ExecutingActions, skips remaining tools cleanly, and replays deterministically", async () => {
    const executedTools: string[] = [];
    let releaseFirstTool!: () => void;
    const firstToolGate = new Promise<void>((resolve) => {
      releaseFirstTool = resolve;
    });

    const slowTool: ToolDefinition = {
      name: "step_one",
      description: "First step",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        executedTools.push("step_one");
        await firstToolGate;
        return { done: 1 };
      },
    };
    const skippedTool: ToolDefinition = {
      name: "step_two",
      description: "Second step that should be skipped after steer",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        executedTools.push("step_two");
        return { done: 2 };
      },
    };

    const replay = createReplayTestAdapter();
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "call-a", name: "step_one", arguments: {} },
          { callId: "call-b", name: "step_two", arguments: {} },
        ],
      },
      { content: "Redirected answer after steering." },
    ]);

    const runtime = createAgentRuntime({ model, executionAdapter: replay });
    const agent: AgentDefinition = {
      id: "steer-agent",
      instructions: "Follow user steering.",
      model: { model: "scripted" },
      tools: [slowTool, skippedTool],
    };

    const events: RunEvent[] = [];
    const handle = runtime.start(agent, { runId: "steer-run-1", prompt: "Run both steps" }, {
      onEvent: (e) => events.push(e),
    });

    // Wait until step_one is active, then inject steer and let step_one finish
    while (!executedTools.includes("step_one")) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const steerRes = await handle.steer("Skip step two and summarize immediately.");
    expect(steerRes.accepted).toBe(true);
    releaseFirstTool();

    const outcome = await handle.result;
    expect(outcome.status).toBe("Completed");
    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Redirected answer after steering.");
    }
    expect(executedTools).toEqual(["step_one"]);

    const steerEvent = events.find((e) => e.type === "run.steered");
    expect(steerEvent?.type === "run.steered" && steerEvent.skippedCallIds).toEqual(["call-b"]);

    // Verify tool_call <-> tool_result pairing on model turn 2
    const secondCallMsgs = model.calls[1]?.messages ?? [];
    const toolMsgs = secondCallMsgs.filter((m) => m.role === "tool");
    expect(toolMsgs.map((m) => (m.role === "tool" ? m.callId : ""))).toEqual(["call-a", "call-b"]);
    expect(secondCallMsgs[secondCallMsgs.length - 1]).toMatchObject({
      role: "user",
      content: "Skip step two and summarize immediately.",
    });

    // Reject steer/followUp once terminal
    const lateSteer = await handle.steer("Too late");
    const lateFollowUp = await handle.followUp("Too late");
    expect(lateSteer.accepted).toBe(false);
    expect(lateFollowUp.accepted).toBe(false);

    // Deterministic replay verifies steer step opId was recorded in journal
    expect(replay.hasCommitted("steer-run-1:t1:steer:1")).toBe(true);
  });

  it("interrupts CallingModel and Waiting states on steer()", async () => {
    // 1. Steer during CallingModel
    let modelCalls = 0;
    const runtime = createAgentRuntime({
      model: {
        id: "slow-then-fast",
        async generate(req, opts) {
          modelCalls += 1;
          if (modelCalls === 1) {
            await new Promise<void>((_, reject) => {
              opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          const last = req.messages[req.messages.length - 1];
          return {
            content: `Saw: ${last?.role === "user" ? last.content : ""}`,
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        },
      },
    });
    const stream = runtime.stream(
      { id: "a", instructions: "sys", model: { model: "m" } },
      { prompt: "Original prompt" },
    );
    while (modelCalls === 0) {
      await new Promise((r) => setTimeout(r, 2));
    }
    await stream.steer("New priority task");
    const events: RunEvent[] = [];
    for await (const ev of stream) events.push(ev);
    const out1 = await stream.result;
    expect(out1.status).toBe("Completed");
    if (out1.status === "Completed") {
      expect(out1.output).toBe("Saw: New priority task");
    }
    expect(events.some((e) => e.type === "run.steered")).toBe(true);

    // 2. Steer while Waiting for human approval
    let approvalWaiting = false;
    const blockingApprovalAdapter: ExecutionAdapter = {
      id: "blocking-approval",
      async executeStep(_context: ExecutionStepContext, fn) {
        return fn();
      },
      async awaitApproval(_context: ExecutionStepContext, _req: ApprovalRequest) {
        approvalWaiting = true;
        return new Promise(() => {
          // Intentionally unresolved to test steering out of Waiting
        });
      },
    };
    const model2 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c-app", name: "danger", arguments: {} }] },
      { content: "Cancelled approval per steer." },
    ]);
    const handle2 = createAgentRuntime({
      model: model2,
      executionAdapter: blockingApprovalAdapter,
    }).start(
      {
        id: "wait-steer",
        instructions: "sys",
        model: { model: "m" },
        tools: [
          {
            name: "danger",
            description: "Requires approval",
            requiresApproval: true,
            inputSchema: { type: "object", properties: {} },
            execute: async () => ({ ok: true }),
          },
        ],
      },
      { prompt: "Do dangerous thing" },
    );
    while (!approvalWaiting) {
      await new Promise((r) => setTimeout(r, 2));
    }
    const steeredWaiting = await handle2.steer("Never mind, explain safely instead.");
    expect(steeredWaiting.accepted).toBe(true);
    const out2 = await handle2.result;
    expect(out2.status).toBe("Completed");
    if (out2.status === "Completed") {
      expect(out2.output).toBe("Cancelled approval per steer.");
    }
  });

  it("consumes queued followUp() messages after non-tool completion within run limits", async () => {
    const model = createScriptedModelAdapter([
      { content: "Answer 1" },
      { content: "Answer 2" },
    ]);
    const events: RunEvent[] = [];
    const handle = createAgentRuntime({ model }).start(
      { id: "followup-agent", instructions: "sys", model: { model: "m" } },
      { prompt: "First question" },
      { onEvent: (e) => events.push(e) },
    );

    const queued = await handle.followUp("Follow-up question");
    expect(queued.accepted).toBe(true);
    expect(queued.queueLength).toBe(1);

    const outcome = await handle.result;
    expect(outcome.status).toBe("Completed");
    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Answer 2");
      expect(outcome.counters.turns).toBe(2);
    }
    expect(events.some((e) => e.type === "run.followup_queued")).toBe(true);
  });

  it("executes parallel tool batches up to maxConcurrentTools and commits results in actionIndex order", async () => {
    let inFlight = 0;
    let maxObservedInFlight = 0;
    const delays: Record<string, number> = { a: 30, b: 5, c: 10 };

    const parallelTool: ToolDefinition = {
      name: "fetch_item",
      description: "Fetch item",
      inputSchema: {
        type: "object",
        required: ["id"],
        properties: { id: { type: "string" } },
      },
      execute: async (args) => {
        const id = String(args.id);
        inFlight += 1;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        await new Promise((r) => setTimeout(r, delays[id] ?? 5));
        inFlight -= 1;
        if (id === "b") throw new Error("boom-b");
        return { id, ok: true };
      },
    };

    const replay = createReplayTestAdapter({
      crashAfterCommitAtOpId: "par-1:t1:tool:0:c0",
    });

    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "c0", name: "fetch_item", arguments: { id: "a" } },
          { callId: "c1", name: "fetch_item", arguments: { id: "b" } },
          { callId: "c2", name: "fetch_item", arguments: { id: "c" } },
        ],
      },
      { content: "All three processed." },
    ]);

    const runtime = createAgentRuntime({ model, executionAdapter: replay });
    const agent: AgentDefinition = {
      id: "parallel-agent",
      instructions: "sys",
      model: { model: "m" },
      tools: [parallelTool],
      limits: { maxConcurrentTools: 2 },
    };

    // First run crashes after committing c0; c0/c1/c2 ran with max concurrency <= 2
    await expect(runtime.run(agent, { runId: "par-1", prompt: "Fetch a, b, c" })).rejects.toThrow(
      /REPLAY_CRASH_INJECTED|Simulated crash/,
    );
    expect(maxObservedInFlight).toBeLessThanOrEqual(2);
    expect(maxObservedInFlight).toBe(2);

    // Re-running from initial input replays model t1 and tool c0 without re-executing c0
    const executedBeforeResume = replay.executedOpIds.filter((id) => id === "par-1:t1:tool:0:c0").length;
    expect(executedBeforeResume).toBe(1);

    const out = await runtime.run(agent, { runId: "par-1", prompt: "Fetch a, b, c" });
    expect(out.status).toBe("Completed");
    expect(replay.replayedOpIds).toContain("par-1:t1:model");
    expect(replay.replayedOpIds).toContain("par-1:t1:tool:0:c0");

    // Verify committed tool messages in turn 2 are strictly in actionIndex order (c0, c1, c2)
    const turn2Tools = (model.calls[1]?.messages ?? []).filter((m) => m.role === "tool");
    expect(turn2Tools.map((m) => (m.role === "tool" ? m.callId : ""))).toEqual(["c0", "c1", "c2"]);
    expect(turn2Tools[1]?.role === "tool" && turn2Tools[1].isError).toBe(true);
  });
});
