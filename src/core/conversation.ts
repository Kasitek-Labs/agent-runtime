import type {
  ConversationRecord,
  ConversationRouting,
  ConversationStore,
  RunOutcome,
} from "../contracts/index.js";

export type { ConversationRouting } from "../contracts/index.js";

export type HandoffOutcome = Extract<RunOutcome, { status: "Handoff" }>;

/**
 * Apply a runtime handoff outcome to a conversation routing record. The next
 * user turn goes to `activeAgentId`.
 */
export function applyHandoffToConversation<T extends ConversationRouting>(
  conversation: T,
  outcome: HandoffOutcome,
): T {
  const activeAgentId =
    outcome.returnToParent && conversation.parentAgentId
      ? conversation.parentAgentId
      : outcome.toAgentId;
  return {
    ...conversation,
    activeAgentId,
  };
}

export interface ConversationRouterOptions {
  store: ConversationStore;
  now?: () => number;
}

/**
 * Runtime-side conversation router. The server owns the durable
 * `ConversationStore`; this class contains the protocol-independent routing
 * behavior so both embedded and server deployments use the same rules.
 */
export class ConversationRouter {
  private readonly store: ConversationStore;
  private readonly now: () => number;

  constructor(options: ConversationRouterOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
  }

  async get(conversationId: string): Promise<ConversationRecord | undefined> {
    return this.store.get(conversationId);
  }

  async activeAgent(conversationId: string): Promise<string | undefined> {
    return (await this.store.get(conversationId))?.activeAgentId;
  }

  async create(
    input: ConversationRouting,
  ): Promise<ConversationRecord> {
    const now = this.now();
    const record: ConversationRecord = {
      ...input,
      createdAtMs: now,
      updatedAtMs: now,
    };
    await this.store.put(record);
    return record;
  }

  async route(
    conversationId: string,
    outcome: HandoffOutcome,
  ): Promise<ConversationRecord> {
    const now = this.now();
    const existing = await this.store.get(conversationId);
    const base: ConversationRecord = existing ?? {
      conversationId,
      activeAgentId: outcome.state.agentId ?? "unknown",
      createdAtMs: now,
      updatedAtMs: now,
    };
    const routed = applyHandoffToConversation(base, outcome);
    const record: ConversationRecord = {
      ...routed,
      updatedAtMs: now,
    };
    await this.store.put(record);
    return record;
  }
}

export function createConversationRouter(
  options: ConversationRouterOptions,
): ConversationRouter {
  return new ConversationRouter(options);
}
