import type { RunOutcome } from "../contracts/index.js";

export interface ConversationRouting {
  conversationId: string;
  activeAgentId: string;
  rootSessionId?: string;
  sessionId?: string;
}

/**
 * Apply a runtime handoff outcome to the server-owned conversation routing
 * record. The next user turn goes to `activeAgentId`.
 */
export function applyHandoffToConversation(
  conversation: ConversationRouting,
  outcome: Extract<RunOutcome, { status: "Handoff" }>,
): ConversationRouting {
  return {
    ...conversation,
    activeAgentId: outcome.toAgentId,
  };
}
