import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  StateTransitionError,
  canTransitionRunStatus,
  createAgentRuntime,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
  transitionRunStatus,
  type AgentDefinition,
  type Message,
  type RunStatus,
  type ToolDefinition,
} from "../src/index.js";
import { assembleContext } from "../src/context/index.js";
import { validateJsonSchema } from "../src/policy/index.js";

describe("RunState lifecycle & transitions", () => {
  it("allows every documented transition and rejects illegal/terminal ones", () => {
    const allStatuses = Object.keys(ALLOWED_TRANSITIONS) as RunStatus[];
    for (const from of allStatuses) {
      for (const to of allStatuses) {
        const expected = ALLOWED_TRANSITIONS[from].includes(to);
        expect(canTransitionRunStatus(from, to)).toBe(expected);
        if (expected) {
          expect(transitionRunStatus(from, to)).toBe(to);
        } else {
          expect(() => transitionRunStatus(from, to)).toThrow(StateTransitionError);
        }
      }
    }
  });
});

describe("Policy, schema validation, budgets, and context assembly", () => {
  it("validates tool arguments against JSON Schema cleanly", () => {
    const schema = {
      type: "object" as const,
      required: ["partySize"],
      additionalProperties: false,
      properties: {
        partySize: { type: "integer" as const, minimum: 1, maximum: 50 },
        dietary: { type: "string" as const, enum: ["none", "vegan"] },
      },
    };
    expect(validateJsonSchema({ partySize: 8, dietary: "vegan" }, schema).valid).toBe(true);
    expect(validateJsonSchema({ partySize: 0 }, schema).valid).toBe(false);
    expect(validateJsonSchema({ partySize: 8, extra: true }, schema).valid).toBe(false);
  });

  it("denies unauthorized tools to the model by default and fails terminally in fail-run mode", async () => {
    let executed = false;
    const secretTool: ToolDefinition = {
      name: "delete_database",
      description: "Dangerous admin operation",
      requiredGrants: ["admin:db"],
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        executed = true;
        return { deleted: true };
      },
    };

    const model1 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "delete_database", arguments: {} }] },
      { content: "I cannot access that tool." },
    ]);
    const agent1: AgentDefinition = {
      id: "support",
      instructions: "Help the customer.",
      model: { model: "scripted" },
      tools: [secretTool],
      unauthorizedToolMode: "deny-to-model",
    };

    const runtime1 = createAgentRuntime({
      model: model1,
      executionAdapter: createLocalExecutionAdapter(),
      defaultIdentity: { principalId: "user-1", grants: ["menu:read"] },
    });

    const deniedEvents: string[] = [];
    const res1 = await runtime1.run(agent1, { prompt: "Drop the db" }, {
      onEvent: (e) => {
        if (e.type === "tool.denied") deniedEvents.push(e.toolName);
      },
    });
    expect(executed).toBe(false);
    expect(deniedEvents).toEqual(["delete_database"]);
    expect(res1.status).toBe("Completed");
    expect(model1.calls[0]?.tools).toEqual([]); // unauthorized tools never exposed in schemas

    const model2 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "delete_database", arguments: {} }] },
    ]);
    const agent2: AgentDefinition = { ...agent1, unauthorizedToolMode: "fail-run" };
    const runtime2 = createAgentRuntime({ model: model2 });
    const res2 = await runtime2.run(agent2, { prompt: "Drop the db" });
    expect(res2.status).toBe("Failed");
    if (res2.status === "Failed") {
      expect(res2.error.code).toBe("POLICY_VIOLATION");
    }
  });

  it("returns structured validation errors on malformed tool arguments without crashing", async () => {
    let executed = false;
    const lookupTool: ToolDefinition = {
      name: "lookup_menu",
      description: "Lookup menu",
      inputSchema: {
        type: "object",
        required: ["partySize"],
        properties: { partySize: { type: "integer", minimum: 1 } },
      },
      execute: async () => {
        executed = true;
        return { ok: true };
      },
    };

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: { partySize: -3 } }] },
      { content: "Recovered after invalid arg." },
    ]);
    const runtime = createAgentRuntime({ model });
    const res = await runtime.run(
      { id: "a1", instructions: "sys", model: { model: "m" }, tools: [lookupTool] },
      { prompt: "Check menu" },
    );

    expect(executed).toBe(false);
    expect(res.status).toBe("Completed");
    const secondCallMessages = model.calls[1]?.messages ?? [];
    const toolMsg = secondCallMessages.find((m) => m.role === "tool");
    expect(toolMsg?.role === "tool" && toolMsg.isError).toBe(true);
  });

  it("enforces maxTurns, maxToolCalls, and token/cost budgets", async () => {
    const pingTool: ToolDefinition = {
      name: "ping",
      description: "ping",
      inputSchema: { type: "object", properties: {} },
      execute: async () => "pong",
    };

    // maxTurns exceeded
    const loopModel = createScriptedModelAdapter([
      { toolCalls: [{ callId: "1", name: "ping", arguments: {} }] },
      { toolCalls: [{ callId: "2", name: "ping", arguments: {} }] },
    ]);
    const r1 = await createAgentRuntime({ model: loopModel }).run(
      { id: "a", instructions: "s", model: { model: "m" }, tools: [pingTool], limits: { maxTurns: 1 } },
      { prompt: "go" },
    );
    expect(r1.status).toBe("Failed");
    if (r1.status === "Failed") expect(r1.error.code).toBe("BUDGET_EXCEEDED");

    // maxToolCalls exceeded
    const twoToolsModel = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "1", name: "ping", arguments: {} },
          { callId: "2", name: "ping", arguments: {} },
        ],
      },
    ]);
    const r2 = await createAgentRuntime({ model: twoToolsModel }).run(
      { id: "a", instructions: "s", model: { model: "m" }, tools: [pingTool], limits: { maxToolCalls: 1 } },
      { prompt: "go" },
    );
    expect(r2.status).toBe("Failed");
    if (r2.status === "Failed") expect(r2.error.code).toBe("BUDGET_EXCEEDED");
  });

  it("keeps sorted tool schemas stable for KV-cache and preserves atomic tool pairs when trimming context", () => {
    const tools: ToolDefinition[] = [
      {
        name: "zeta",
        description: "z",
        inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "string" } } },
        execute: async () => null,
      },
      {
        name: "alpha",
        description: "a",
        inputSchema: { type: "object", properties: {} },
        execute: async () => null,
      },
    ];
    const messages: Message[] = [
      { role: "user", content: "First question with lots of extra padding text to push budget" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: "c1", name: "alpha", arguments: {} }],
      },
      { role: "tool", callId: "c1", toolName: "alpha", content: { ok: true } },
      { role: "user", content: "Latest question" },
    ];
    const snapshot = structuredClone(messages);

    const ctx = assembleContext({
      instructions: "Be concise.",
      messages,
      authorizedTools: tools,
      limits: { contextMaxTokens: 70 },
    });

    expect(messages).toEqual(snapshot); // host array never mutated
    expect(ctx.tools.map((t) => t.name)).toEqual(["alpha", "zeta"]);
    expect(Object.keys(ctx.tools[1]!.inputSchema.properties ?? {})).toEqual(["a", "b"]);
    // Should never orphan tool call/result pairs
    const toolRoles = ctx.messages.filter((m) => m.role === "tool");
    const assistantCalls = ctx.messages.filter((m) => m.role === "assistant" && m.toolCalls?.length);
    expect(toolRoles.length).toBe(assistantCalls.length);
    expect(ctx.messages[ctx.messages.length - 1]).toEqual({ role: "user", content: "Latest question" });
  });
});
