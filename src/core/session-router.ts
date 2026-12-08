import type {
  RunOutcome,
  SessionRouteRecord,
  SessionRouteStore,
  SessionRouting,
} from "../contracts/index.js";

export type { SessionRouting } from "../contracts/index.js";

export type HandoffOutcome = Extract<RunOutcome, { status: "Handoff" }>;

/**
 * Apply a runtime handoff outcome to a session routing record. The next
 * user turn in that session goes to `activeAgentId`.
 */
export function applyHandoffToSession<T extends SessionRouting>(
  session: T,
  outcome: HandoffOutcome,
): T {
  const activeAgentId =
    outcome.returnToParent && session.parentAgentId
      ? session.parentAgentId
      : outcome.toAgentId;
  return {
    ...session,
    activeAgentId,
  };
}

export interface SessionRouterOptions {
  store: SessionRouteStore;
  now?: () => number;
}

/**
 * Runtime-side session router. The server owns the durable
 * `SessionRouteStore`; this class contains the protocol-independent routing
 * behavior so both embedded and server deployments use the same rules.
 */
export class SessionRouter {
  private readonly store: SessionRouteStore;
  private readonly now: () => number;

  constructor(options: SessionRouterOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  async get(sessionId: string): Promise<SessionRouteRecord | undefined> {
    return this.store.get(sessionId);
  }

  async activeAgent(sessionId: string): Promise<string | undefined> {
    return (await this.store.get(sessionId))?.activeAgentId;
  }

  async create(input: SessionRouting): Promise<SessionRouteRecord> {
    const now = this.now();
    const record: SessionRouteRecord = {
      ...input,
      createdAtMs: now,
      updatedAtMs: now,
    };
    await this.store.put(record);
    return record;
  }

  async route(
    sessionId: string,
    outcome: HandoffOutcome,
  ): Promise<SessionRouteRecord> {
    const now = this.now();
    const existing = await this.store.get(sessionId);
    const base: SessionRouteRecord = existing ?? {
      sessionId,
      activeAgentId: outcome.state.agentId ?? "unknown",
      createdAtMs: now,
      updatedAtMs: now,
    };
    const routed = applyHandoffToSession(base, outcome);
    const record: SessionRouteRecord = {
      ...routed,
      updatedAtMs: now,
    };
    await this.store.put(record);
    return record;
  }
}

export function createSessionRouter(
  options: SessionRouterOptions,
): SessionRouter {
  return new SessionRouter(options);
}
