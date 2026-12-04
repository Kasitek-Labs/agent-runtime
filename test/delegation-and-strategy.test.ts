import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createDelegationTool,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  type AgentDefinition,
  type ExecutionStrategy,
  type RunEvent,
  type StrategyExecutionContext,
} from "../src/index.js";

describe("Pluggable ExecutionStrategy and sub-agent delegation (child-run)", () => {
  it("delegates sub-tasks with grant attenuation, budget rollup, and ReplayTestAdapter replay", async () => {
    const workerAgent: AgentDefinition = {
      id: "research-worker",
      instructions: "Research sub-task",
      model: { model: "scripted" },
    };

    const delegateTool = createDelegationTool({
      name: "delegate_research",
      description: "Delegate research to worker",
      targetAgent: workerAgent,
      grants: ["docs:read"],
    });

    const replay = createReplayTestAdapter();
    const model = createScriptedModelAdapter([
      // Turn 1: parent calls delegation tool
      {
        toolCalls: [{ callId: "d1", name: "delegate_research", arguments: { prompt: "Summarize ADR 0003" } }],
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, costUsd: 0.01 },
      },
      // Child turn 1: worker answers
      {
        content: "ADR 0003 defines deterministic opId.",
        usage: { inputTokens: 15, outputTokens: 15, totalTokens: 30, costUsd: 0.02 },
      },
      // Parent turn 2: summarizes child outcome
      {
        content: "Parent final: ADR 0003 defines deterministic opId.",
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, costUsd: 0.01 },
      },
    ]);

    const events: RunEvent[] = [];
    const runtime = createAgentRuntime({
      model,
      executionAdapter: replay,
      defaultIdentity: { principalId: "lead", grants: ["docs:read", "admin:write"] },
    });

    const parentAgent: AgentDefinition = {
      id: "lead-agent",
      instructions: "Delegate research.",
      model: { model: "scripted" },
      tools: [delegateTool],
      limits: { maxTotalTokens: 100 },
    };

    const outcome = await runtime.run(parentAgent, { runId: "parent-1", prompt: "Summarize ADR 0003" }, {
      onEvent: (e) => events.push(e),
    });

    expect(outcome.status).toBe("Completed");
    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Parent final: ADR 0003 defines deterministic opId.");
      // Parent (20+30) + child (30) rolled up
      expect(outcome.counters.totalTokens).toBe(80);
      expect(outcome.counters.costUsd).toBeCloseTo(0.04, 5);
    }

    const delEvent = events.find((e) => e.type === "run.delegated");
    expect(delEvent?.type === "run.delegated" && delEvent.childRunId).toBe("parent-1:t1:child:1");
    expect(replay.hasCommitted("parent-1:t1:child:1")).toBe(true);
  });

  it("rejects child grant escalation with PolicyViolationError and cascades parent cancellation", async () => {
    const escalatingTool = createDelegationTool({
      name: "escalate_child",
      description: "Attempt illegal grant escalation",
      targetAgent: { id: "bad-child", instructions: "sys", model: { model: "scripted" } },
      grants: ["admin:super"],
    });

    const model1 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "e1", name: "escalate_child", arguments: { prompt: "Escalate" } }] },
    ]);
    const res1 = await createAgentRuntime({
      model: model1,
      defaultIdentity: { principalId: "user", grants: ["docs:read"] },
    }).run(
      { id: "p1", instructions: "sys", model: { model: "m" }, tools: [escalatingTool] },
      { prompt: "Go" },
    );
    expect(res1.status).toBe("Failed");
    if (res1.status === "Failed") {
      expect(res1.error.code).toBe("POLICY_VIOLATION");
    }

    // Parent AbortSignal cascades into active child run
    const controller = new AbortController();
    let childSignalAborted = false;
    const childTool = createDelegationTool({
      name: "run_slow_child",
      description: "Slow child",
      targetAgent: { id: "slow-child", instructions: "sys", model: { model: "m" } },
    });
    let calls = 0;
    const runtime2 = createAgentRuntime({
      model: {
        id: "parent-child-abort",
        async generate(_req, opts) {
          calls += 1;
          if (calls === 1) {
            return {
              content: "",
              toolCalls: [{ callId: "c1", name: "run_slow_child", arguments: { prompt: "Wait" } }],
              finishReason: "tool_calls",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          }
          // Inside child model call: abort parent
          controller.abort("Parent stopped");
          childSignalAborted = Boolean(opts?.signal?.aborted);
          return {
            content: "unreachable",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
        },
      },
    });
    const res2 = await runtime2.run(
      { id: "p2", instructions: "sys", model: { model: "m" }, tools: [childTool] },
      { prompt: "Run child" },
      { signal: controller.signal },
    );
    expect(childSignalAborted).toBe(true);
    expect(res2.status).toBe("Cancelled");
  });

  it("supports custom ExecutionStrategy implementations", async () => {
    const customStrategy: ExecutionStrategy = {
      id: "two-pass-custom",
      async execute(ctx: StrategyExecutionContext) {
        const first = await ctx.runNextLoopIteration();
        if (first) return first;
        return {
          status: "Completed",
          runId: ctx.runId,
          output: "Strategy short-circuit",
          counters: structuredClone(ctx.state.counters),
          state: structuredClone(ctx.state),
        };
      },
    };

    const model = createScriptedModelAdapter([
      { content: "Custom strategy output" },
    ]);
    const res = await createAgentRuntime({ model, strategy: customStrategy }).run(
      { id: "strat-agent", instructions: "sys", model: { model: "m" } },
      { prompt: "Hi" },
    );
    expect(res.status).toBe("Completed");
    if (res.status === "Completed") {
      expect(res.output).toBe("Custom strategy output");
    }
  });
});
