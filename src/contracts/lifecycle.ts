import { StateTransitionError } from "./errors.js";
import type { JsonObject, Message, RunCounters } from "./types.js";

export type RunStatus =
  | "Created"
  | "Preparing"
  | "BuildingContext"
  | "CallingModel"
  | "ExecutingActions"
  | "Waiting"
  | "Completed"
  | "Failed"
  | "Cancelled";

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "Completed",
  "Failed",
  "Cancelled",
]);

export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "Created",
  "Preparing",
  "BuildingContext",
  "CallingModel",
  "ExecutingActions",
  "Waiting",
]);

export const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  Created: ["Preparing", "Cancelled", "Failed"],
  Preparing: ["BuildingContext", "Cancelled", "Failed"],
  BuildingContext: ["CallingModel", "Cancelled", "Failed"],
  CallingModel: ["Completed", "BuildingContext", "ExecutingActions", "Waiting", "Failed", "Cancelled"],
  ExecutingActions: ["BuildingContext", "Waiting", "Failed", "Cancelled"],
  Waiting: ["ExecutingActions", "BuildingContext", "Failed", "Cancelled"],
  Completed: [],
  Failed: [],
  Cancelled: [],
};

export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function transitionRunStatus(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransitionRunStatus(from, to)) {
    throw new StateTransitionError(from, to);
  }
  return to;
}

export interface PendingApproval {
  opId: string;
  callId: string;
  toolName: string;
  arguments: JsonObject;
  actionIndex: number;
  turn: number;
  reason?: string;
}

export interface RunStateErrorRecord {
  code: string;
  message: string;
}

export interface RunState {
  schemaVersion: 1;
  runId: string;
  status: RunStatus;
  turn: number;
  messages: Message[];
  counters: RunCounters;
  pendingApproval?: PendingApproval;
  finalOutput?: string;
  error?: RunStateErrorRecord;
}

export function createInitialRunState(runId: string, messages: Message[]): RunState {
  return {
    schemaVersion: 1,
    runId,
    status: "Created",
    turn: 0,
    messages,
    counters: {
      turns: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
    },
  };
}
