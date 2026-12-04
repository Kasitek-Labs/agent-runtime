import { describe, expect, it } from "vitest";
import {
  createSessionTaskTool,
  type AgentSessionPort,
  type SpawnRequest,
  type ToolExecutionContext,
} from "../src/index.js";

function context(callId: string): ToolExecutionContext {
  return {
    runId: "run-1",
    turn: 2,
    callId,
    identity: { principalId: "principal-1", grants: [] },
    signal: new AbortController().signal,
  };
}

describe("deterministic session task identity", () => {
  it("uses the same request and message IDs for the same tool call context", async () => {
    const spawned: SpawnRequest[] = [];
    const port = {
      async spawn(request: SpawnRequest) {
        spawned.push(request);
        return {
          descriptor: {
            sessionId: request.requestId ?? "child",
            rootSessionId: request.requestId ?? "child",
            agentId: request.agentId,
            mode: request.mode,
            status: "completed",
            depth: 1,
            createdAtMs: 1,
            updatedAtMs: 1,
          },
          async wait() {
            return {
              status: "Completed",
              runId: request.requestId ?? "child",
              output: "done",
              finishReason: "stop",
              counters: {
                turns: 1,
                toolCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                cachedInputTokens: 0,
                costUsd: 0,
              },
              state: {},
            };
          },
          async close() {},
        };
      },
    } as unknown as AgentSessionPort;

    const tool = createSessionTaskTool({ port, agentId: "child" });
    await tool.execute({ message: "do the task" }, context("call-1"));
    await tool.execute({ message: "do the task" }, context("call-1"));

    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.requestId).toBe("session:run-1:2:call-1");
    expect(spawned[1]?.requestId).toBe(spawned[0]?.requestId);
    expect(spawned[1]?.task.id).toBe(spawned[0]?.task.id);
    expect(spawned[0]?.task.id).toBe("session:run-1:2:call-1");
  });
});
