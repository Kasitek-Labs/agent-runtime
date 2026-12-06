import { describe, expect, it } from "vitest";
import {
  ReplayCrashError,
  createAgentRuntime,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  type AgentDefinition,
  type ToolDefinition,
} from "../src/index.js";

describe("ReplayTestAdapter crash recovery & approval suspend/resume", () => {
  it("replays committed model steps without re-invoking ModelProviderPort after crash", async () => {
    let toolCalls = 0;
    const lookupTool: ToolDefinition = {
      name: "lookup_menu",
      description: "lookup",
      inputSchema: { type: "object", properties: { partySize: { type: "integer" } } },
      execute: async (args) => {
        toolCalls += 1;
        return { platters: 2, partySize: args.partySize };
      },
    };

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: { partySize: 8 } }] },
      { content: "Confirmed 2 platters for 8." },
    ]);

    const runId = "run-crash-1";
    const replay = createReplayTestAdapter({
      crashAfterCommitAtOpId: `${runId}:t1:model`,
    });

    const agent: AgentDefinition = {
      id: "catering",
      instructions: "Help.",
      model: { model: "scripted" },
      tools: [lookupTool],
    };

    const runtime = createAgentRuntime({ model, executionAdapter: replay });

    await expect(
      runtime.run(agent, { runId, prompt: "Platters for 8?" }),
    ).rejects.toThrow(ReplayCrashError);

    expect(model.calls.length).toBe(1);
    expect(replay.hasCommitted(`${runId}:t1:model`)).toBe(true);
    expect(toolCalls).toBe(0);

    // Re-run with the same runId & replay adapter: turn 1 model must replay from journal (0 extra model calls for t1)
    const recovered = await runtime.run(agent, { runId, prompt: "Platters for 8?" });

    expect(recovered.status).toBe("Completed");
    if (recovered.status === "Completed") {
      expect(recovered.output).toBe("Confirmed 2 platters for 8.");
    }
    expect(model.calls.length).toBe(2); // 1 for t1 (from before crash) + 1 for t2 (not 3!)
    expect(replay.replayedOpIds).toContain(`${runId}:t1:model`);
    expect(toolCalls).toBe(1);
  });

  it("suspends at Waiting for human approval and resumes cleanly on approve or deny", async () => {
    let refundCount = 0;
    const refundTool: ToolDefinition = {
      name: "issue_refund",
      description: "Issue a refund",
      requiresApproval: true,
      inputSchema: { type: "object", required: ["amount"], properties: { amount: { type: "number" } } },
      execute: async (args) => {
        refundCount += 1;
        return { refunded: args.amount };
      },
    };

    // Case 1: Suspend -> Approve -> Execute -> Complete
    const model1 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "ref_1", name: "issue_refund", arguments: { amount: 42 } }] },
      { content: "Refund of $42 completed." },
    ]);
    const replay1 = createReplayTestAdapter();
    const agent: AgentDefinition = {
      id: "billing",
      instructions: "Handle refunds.",
      model: { model: "scripted" },
      tools: [refundTool],
    };
    const rt1 = createAgentRuntime({ model: model1, executionAdapter: replay1 });

    const waitingOutcome = await rt1.run(agent, { runId: "run-app-1", prompt: "Refund $42" });
    expect(waitingOutcome.status).toBe("Waiting");
    expect(refundCount).toBe(0);

    if (waitingOutcome.status !== "Waiting") throw new Error("Expected Waiting");
    replay1.supplyApproval(waitingOutcome.pendingApprovals[0]!.opId, {
      approved: true,
      decidedBy: "enoch",
    });

    const resumedApproved = await rt1.resume(agent, waitingOutcome.state);
    expect(resumedApproved.status).toBe("Completed");
    if (resumedApproved.status === "Completed") {
      expect(resumedApproved.output).toBe("Refund of $42 completed.");
    }
    expect(refundCount).toBe(1);

    // Case 2: Suspend -> Deny -> Transition Waiting -> BuildingContext -> Model handles denial
    const model2 = createScriptedModelAdapter([
      { toolCalls: [{ callId: "ref_2", name: "issue_refund", arguments: { amount: 500 } }] },
      { content: "Your refund request was denied by a reviewer." },
    ]);
    const replay2 = createReplayTestAdapter();
    const rt2 = createAgentRuntime({ model: model2, executionAdapter: replay2 });

    const waiting2 = await rt2.run(agent, { runId: "run-app-2", prompt: "Refund $500" });
    expect(waiting2.status).toBe("Waiting");
    if (waiting2.status !== "Waiting") throw new Error("Expected Waiting");

    const resumedDenied = await rt2.resume(agent, waiting2.state, {
      approvalDecision: { approved: false, reason: "Amount exceeds limit" },
    });
    expect(resumedDenied.status).toBe("Completed");
    if (resumedDenied.status === "Completed") {
      expect(resumedDenied.output).toBe("Your refund request was denied by a reviewer.");
    }
    expect(refundCount).toBe(1); // still 1, never executed on denial
  });
});
