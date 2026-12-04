import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createScriptedModelAdapter,
  type AgentDefinition,
  type RunSource,
} from "../src/index.js";

function fixedSource(): RunSource {
  let counter = 0;
  return {
    now: () => 2_000_000_000_000,
    id: (prefix) => `${prefix}-${++counter}`,
  };
}

const agent: AgentDefinition = {
  id: "deterministic-agent",
  instructions: "Be deterministic.",
  model: { model: "scripted", maxOutputTokens: 100 },
  context: { contextWindow: 10_000 },
};

describe("deterministic run source", () => {
  it("reconstructs identical message IDs and timestamps from the same source sequence", async () => {
    const first = await createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "hello" }]),
      source: fixedSource(),
    }).run(agent, { runId: "run-1", prompt: "hi" });
    const second = await createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "hello" }]),
      source: fixedSource(),
    }).run(agent, { runId: "run-1", prompt: "hi" });

    expect(first.status).toBe("Completed");
    expect(second.status).toBe("Completed");
    if (first.status !== "Completed" || second.status !== "Completed") return;

    expect(first.state.createdAtMs).toBe(2_000_000_000_000);
    expect(first.state.updatedAtMs).toBe(2_000_000_000_000);
    expect(first.state.messages.map((message) => message.id)).toEqual(
      second.state.messages.map((message) => message.id),
    );
    expect(first.state.messages.map((message) => message.id)).toEqual([
      "msg-1",
      "asst-2",
    ]);
  });
});
