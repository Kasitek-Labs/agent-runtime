import { describe, expect, it } from "vitest";
import {
  TerminalRunError,
  createAgentRuntime,
  createScriptedModelAdapter,
  type AgentDefinition,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

describe("RunCoordinator execution flow & streaming", () => {
  it("executes the two-turn lookup_menu(8) journey (04-sequence) and correlates call IDs", async () => {
    const lookupMenu: ToolDefinition = {
      name: "lookup_menu",
      description: "Check platter availability",
      requiredGrants: ["menu:read"],
      inputSchema: {
        type: "object",
        required: ["partySize"],
        properties: { partySize: { type: "integer", minimum: 1 } },
      },
      execute: async (args) => ({
        available: true,
        partySize: args.partySize,
        platters: ["Mezze Platter", "Roast Platter"],
      }),
    };

    const model = createScriptedModelAdapter([
      {
        toolCalls: [{ callId: "call_menu_8", name: "lookup_menu", arguments: { partySize: 8 } }],
        usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
      },
      {
        chunks: ["Yes, ", "we have ", "platters for eight people."],
        usage: { inputTokens: 80, outputTokens: 12, totalTokens: 92 },
      },
    ]);

    const agent: AgentDefinition = {
      id: "catering-support",
      instructions: "Answer catering questions accurately.",
      model: { model: "scripted-v1" },
      tools: [lookupMenu],
    };

    const runtime = createAgentRuntime({
      model,
      defaultIdentity: { tenantId: "t1", principalId: "guest-1", grants: ["menu:read"] },
    });

    const stream = runtime.stream(agent, { prompt: "Do you have platters for eight people?" });
    const events: RunEvent[] = [];
    for await (const ev of stream) {
      events.push(ev);
    }
    const outcome = await stream.result;

    expect(outcome.status).toBe("Completed");
    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Yes, we have platters for eight people.");
      expect(outcome.counters.turns).toBe(2);
      expect(outcome.counters.toolCalls).toBe(1);
      expect(outcome.counters.totalTokens).toBe(147);
    }

    const deltas = events.filter((e) => e.type === "text.delta").map((e) => e.delta);
    expect(deltas).toEqual(["Yes, ", "we have ", "platters for eight people."]);
    expect(model.calls.length).toBe(2);
    const secondCallToolMsg = model.calls[1]?.messages.find((m) => m.role === "tool");
    expect(secondCallToolMsg?.role === "tool" && secondCallToolMsg.callId).toBe("call_menu_8");
  });

  it("converts recoverable tool errors to structured tool messages while failing on TerminalRunError", async () => {
    const flakyTool: ToolDefinition = {
      name: "flaky",
      description: "fails once recoverably",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        throw new Error("Temporary upstream timeout");
      },
    };
    const fatalTool: ToolDefinition = {
      name: "fatal",
      description: "fatal error",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        throw new TerminalRunError("Corrupt workspace state");
      },
    };

    const m1 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "flaky", arguments: {} }] },
      { content: "Tool failed cleanly, moving on." },
    ]);
    const r1 = await createAgentRuntime({ model: m1 }).run(
      { id: "a", instructions: "sys", model: { model: "m" }, tools: [flakyTool] },
      { prompt: "run" },
    );
    expect(r1.status).toBe("Completed");
    const toolResultMsg = m1.calls[1]?.messages.find((m) => m.role === "tool");
    expect(toolResultMsg?.role === "tool" && toolResultMsg.isError).toBe(true);

    const m2 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "fatal", arguments: {} }] },
    ]);
    const r2 = await createAgentRuntime({ model: m2 }).run(
      { id: "a", instructions: "sys", model: { model: "m" }, tools: [fatalTool] },
      { prompt: "run" },
    );
    expect(r2.status).toBe("Failed");
    if (r2.status === "Failed") expect(r2.error.code).toBe("TERMINAL_RUN_ERROR");
  });

  it("cancels cleanly via AbortSignal from CallingModel and ExecutingActions without late replacement", async () => {
    const controller = new AbortController();
    const slowTool: ToolDefinition = {
      name: "slow",
      description: "aborts mid-tool",
      inputSchema: { type: "object", properties: {} },
      execute: async (_args, ctx) => {
        controller.abort("user stopped run");
        expect(ctx.signal.aborted).toBe(true);
        return { late: true };
      },
    };

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "slow", arguments: {} }] },
      { content: "Should never run" },
    ]);

    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({ model }).run(
      { id: "a", instructions: "sys", model: { model: "m" }, tools: [slowTool] },
      { prompt: "start" },
      { signal: controller.signal, onEvent: (e) => events.push(e) },
    );

    expect(outcome.status).toBe("Cancelled");
    expect(model.calls.length).toBe(1);
    expect(events.some((e) => e.type === "run.cancelled")).toBe(true);
    expect(events.some((e) => e.type === "run.completed")).toBe(false);
  });
});
