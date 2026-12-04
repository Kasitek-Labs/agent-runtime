import type {
  AgentSessionDescriptor,
  AgentSessionStatus,
  RunEvent,
} from "../contracts/index.js";

/**
 * Streaming projection of session lifecycle events into an agent tree.
 *
 * Servers can feed the same events they send over SSE into this projection to
 * rebuild the tree after a reconnect. It intentionally contains no business
 * logic beyond session/agent topology and status.
 */
export class SessionTreeProjection {
  private readonly nodes = new Map<string, AgentSessionDescriptor>();

  apply(event: RunEvent): void {
    if (event.type === "session.spawned") {
      const now = Date.now();
      this.nodes.set(event.sessionId, {
        sessionId: event.sessionId,
        rootSessionId: event.rootSessionId,
        ...(event.parentSessionId !== undefined
          ? { parentSessionId: event.parentSessionId }
          : {}),
        agentId: event.agentId,
        mode: event.mode,
        status: "created",
        depth: event.depth,
        createdAtMs: now,
        updatedAtMs: now,
      });
      return;
    }
    if (event.type === "session.status") {
      this.updateStatus(event.sessionId, event.status);
      return;
    }
    if (event.type === "session.closed") {
      this.updateStatus(event.sessionId, "closed");
    }
  }

  private updateStatus(sessionId: string, status: AgentSessionStatus): void {
    const node = this.nodes.get(sessionId);
    if (!node) return;
    node.status = status;
    node.updatedAtMs = Date.now();
  }

  get(sessionId: string): AgentSessionDescriptor | undefined {
    const node = this.nodes.get(sessionId);
    return node ? structuredClone(node) : undefined;
  }

  roots(): readonly AgentSessionDescriptor[] {
    return [...this.nodes.values()]
      .filter((node) => node.parentSessionId === undefined)
      .map((node) => structuredClone(node));
  }

  children(parentSessionId: string): readonly AgentSessionDescriptor[] {
    return [...this.nodes.values()]
      .filter((node) => node.parentSessionId === parentSessionId)
      .map((node) => structuredClone(node));
  }

  list(rootSessionId?: string): readonly AgentSessionDescriptor[] {
    return [...this.nodes.values()]
      .filter((node) => !rootSessionId || node.rootSessionId === rootSessionId)
      .map((node) => structuredClone(node));
  }
}

export function projectSessionTree(events: Iterable<RunEvent>): SessionTreeProjection {
  const projection = new SessionTreeProjection();
  for (const event of events) projection.apply(event);
  return projection;
}
