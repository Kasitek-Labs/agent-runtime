import {
  ResumeStateError,
  type AgentDefinition,
  type RunState,
} from "../contracts/index.js";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Migrate a persisted run state to the current schema.
 *
 * v1 did not carry agent identity, timestamps, context enrichments, or a
 * compaction record. Those fields are additive, so an old state is safe to
 * resume after filling them in.
 */
export function migrateRunState(input: unknown): RunState {
  if (!isRecord(input)) {
    throw new ResumeStateError("RunState must be an object");
  }

  const state = structuredClone(input) as UnknownRecord;
  const version = state.schemaVersion;

  if (version !== 1 && version !== 2) {
    throw new ResumeStateError(
      `Unsupported RunState schemaVersion "${String(version)}"`,
      { schemaVersion: version },
    );
  }

  if (!state.runId || typeof state.runId !== "string") {
    throw new ResumeStateError("RunState.runId must be a non-empty string");
  }
  if (typeof state.status !== "string") {
    throw new ResumeStateError("RunState.status must be a string");
  }
  if (typeof state.turn !== "number") {
    throw new ResumeStateError("RunState.turn must be a number");
  }
  if (!Array.isArray(state.messages)) {
    throw new ResumeStateError("RunState.messages must be an array");
  }
  if (!isRecord(state.counters)) {
    throw new ResumeStateError("RunState.counters must be an object");
  }

  if (version === 1) {
    state.schemaVersion = 2;
    state.createdAtMs = Date.now();
    state.enrichments = [];
  }
  if (typeof state.createdAtMs !== "number") {
    state.createdAtMs = Date.now();
  }
  if (state.enrichments === undefined) {
    state.enrichments = [];
  }
  if (!Array.isArray(state.enrichments)) {
    throw new ResumeStateError("RunState.enrichments must be an array");
  }

  return state as unknown as RunState;
}

export function assertAgentCompatible(state: RunState, agent: AgentDefinition): void {
  if (state.agentId !== undefined && state.agentId !== agent.id) {
    throw new ResumeStateError(
      `RunState belongs to agent "${state.agentId}", not "${agent.id}"`,
      { stateAgentId: state.agentId, agentId: agent.id },
    );
  }
  if (
    state.agentVersion !== undefined &&
    agent.version !== undefined &&
    state.agentVersion !== agent.version
  ) {
    throw new ResumeStateError(
      `RunState belongs to agent version "${state.agentVersion}", not "${agent.version}"`,
      { stateAgentVersion: state.agentVersion, agentVersion: agent.version },
    );
  }
}
