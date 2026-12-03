import type { PendingApproval, RunState, RunStatus } from "./lifecycle.js";
import type { JsonObject, JsonValue, RunCounters, UsageMetrics } from "./types.js";

export type RunEvent =
  | {
      type: "run.started";
      runId: string;
      agentId: string;
      timestampMs: number;
    }
  | {
      type: "state.transition";
      runId: string;
      from: RunStatus;
      to: RunStatus;
      turn: number;
    }
  | {
      type: "turn.started";
      runId: string;
      turn: number;
    }
  | {
      type: "text.delta";
      runId: string;
      turn: number;
      delta: string;
    }
  | {
      type: "turn.completed";
      runId: string;
      turn: number;
      usage: UsageMetrics;
    }
  | {
      type: "tool.requested";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      arguments: JsonObject;
    }
  | {
      type: "tool.denied";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      reason: string;
    }
  | {
      type: "tool.completed";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      result: JsonValue;
      isError: boolean;
    }
  | {
      type: "run.steered";
      runId: string;
      turn: number;
      message: string;
      skippedCallIds: readonly string[];
    }
  | {
      type: "run.followup_queued";
      runId: string;
      message: string;
      queueLength: number;
    }
  | {
      type: "context.compacted";
      runId: string;
      turn: number;
      droppedTurns: number;
      prunedToolOutputs: number;
      tokensBefore: number;
      tokensAfter: number;
    }
  | {
      type: "run.delegated";
      runId: string;
      parentRunId: string;
      childRunId: string;
      childAgentId: string;
      turn: number;
    }
  | {
      type: "run.waiting";
      runId: string;
      pendingApproval: PendingApproval;
    }
  | {
      type: "run.completed";
      runId: string;
      output: string;
      counters: RunCounters;
    }
  | {
      type: "run.failed";
      runId: string;
      code: string;
      message: string;
      counters: RunCounters;
    }
  | {
      type: "run.cancelled";
      runId: string;
      reason: string;
      counters: RunCounters;
    };

export type RunOutcome =
  | {
      status: "Completed";
      runId: string;
      output: string;
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Waiting";
      runId: string;
      pendingApproval: PendingApproval;
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Cancelled";
      runId: string;
      reason: string;
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Failed";
      runId: string;
      error: {
        code: string;
        message: string;
        retryable: boolean;
      };
      counters: RunCounters;
      state: RunState;
    };
