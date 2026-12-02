import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PlatformError, type InitiatingPrincipal } from "../../contracts/primitives";

export class ConversationStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async createConversation(input: {
    organizationId: string;
    agentId: string;
    principal: InitiatingPrincipal;
    title?: string;
  }) {
    const id = randomUUID();
    const res = await this.pool.query(
      `INSERT INTO ${this.schema}.conversations(id, title, organization_id, agent_id, principal)
       VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`,
      [id, input.title ?? null, input.organizationId, input.agentId, JSON.stringify(input.principal)],
    );
    return {
      id: String(res.rows[0]!.id),
      organizationId: String(res.rows[0]!.organization_id),
      agentId: String(res.rows[0]!.agent_id),
      title: res.rows[0]!.title ? String(res.rows[0]!.title) : null,
      createdAt: new Date(String(res.rows[0]!.created_at)).toISOString(),
    };
  }

  async listMessages(organizationId: string, conversationId: string, limit = 100) {
    const conv = await this.pool.query(
      `SELECT 1 FROM ${this.schema}.conversations WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [organizationId, conversationId],
    );
    if (!conv.rowCount) throw new PlatformError("CONVERSATION_NOT_FOUND", 404, "Conversation not found");
    const res = await this.pool.query(
      `SELECT id, sequence::text, role, content, task_id, tool_calls, tool_call_id, created_at
       FROM ${this.schema}.messages
       WHERE organization_id = $1 AND conversation_id = $2
       ORDER BY sequence ASC
       LIMIT $3`,
      [organizationId, conversationId, Math.min(250, Math.max(1, limit))],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      sequence: Number(r.sequence),
      role: String(r.role),
      content: String(r.content),
      taskId: r.task_id ? String(r.task_id) : null,
      toolCalls: r.tool_calls ?? null,
      toolCallId: r.tool_call_id ? String(r.tool_call_id) : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
    }));
  }
}
