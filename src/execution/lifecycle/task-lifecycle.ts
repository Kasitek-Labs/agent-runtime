import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PlatformError, type TaskState } from "../../contracts/primitives";
import { agentConfigurationSchema, type AgentConfiguration, type TaskRecord } from "../../contracts/execution";
import type { HarnessToolCall } from "../../contracts/model-messages";
import { transaction } from "../../infrastructure/database";
import type { EventStore } from "../../observability/event-store";
import type { RuntimeMetrics } from "../../observability/metrics";

export class TaskLifecycleStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly eventStore: EventStore,
    private readonly metrics?: RuntimeMetrics,
  ) {}

  async loadTaskWithConfig(taskId: string): Promise<{ task: TaskRecord; configuration: AgentConfiguration }> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT t.*, av.configuration AS version_configuration
       FROM ${this.schema}.tasks t
       JOIN ${this.schema}.agent_versions av ON av.id = t.version_id
       WHERE t.id = $1`,
      [taskId],
    );
    if (!res.rowCount) {
      throw new PlatformError("TASK_NOT_FOUND", 404, `Task ${taskId} not found`);
    }
    const r = res.rows[0]!;
    const configuration = agentConfigurationSchema.parse(r.effective_configuration ?? r.version_configuration);
    const task: TaskRecord = {
      id: String(r.id),
      organization_id: String(r.organization_id),
      agent_id: String(r.agent_id),
      resource_id: String(r.resource_id),
      caller_client_id: String(r.caller_client_id),
      principal: r.principal as TaskRecord["principal"],
      version_id: String(r.version_id),
      grant_id: String(r.grant_id),
      conversation_id: String(r.conversation_id),
      request_key: String(r.request_key),
      request_digest: String(r.request_digest),
      input: String(r.input),
      state: r.state as TaskState,
      execution_purpose: String(r.execution_purpose),
      turn_sequence: Number(r.turn_sequence),
      harness_release: String(r.harness_release),
      root_task_id: String(r.root_task_id),
      parent_task_id: r.parent_task_id ? String(r.parent_task_id) : null,
      depth: Number(r.depth),
      delegation_operation_id: r.delegation_operation_id ? String(r.delegation_operation_id) : null,
      effective_configuration: configuration,
      tokens_used: Number(r.tokens_used),
      tokens_reserved: Number(r.tokens_reserved),
      model_calls: Number(r.model_calls),
      tool_calls: Number(r.tool_calls),
      deadline_at: new Date(String(r.deadline_at)).toISOString(),
      control_generation: Number(r.control_generation),
      runtime_invocation_id: r.runtime_invocation_id ? String(r.runtime_invocation_id) : null,
      output: r.output ? String(r.output) : null,
      error_code: r.error_code ? String(r.error_code) : null,
      created_at: new Date(String(r.created_at)).toISOString(),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
    return { task, configuration };
  }

  async ensureRunning(taskId: string, invocationId?: string): Promise<boolean> {
    return transaction(this.pool, async (db) => {
      const res = await db.query<{ state: string; root_task_id: string; organization_id: string; root_token_limit: number; conversation_id: string; agent_id: string }>(
        `SELECT state, root_task_id, organization_id, root_token_limit, conversation_id, agent_id
         FROM ${this.schema}.tasks WHERE id = $1 FOR UPDATE`,
        [taskId],
      );
      if (!res.rowCount) return false;
      const t = res.rows[0]!;
      if (["completed", "incomplete", "refused", "failed", "cancelled", "uncertain"].includes(t.state)) {
        return false;
      }
      if (t.state === "cancel_requested") {
        await this.markSettledInTx(db, { taskId, organizationId: t.organization_id, agentId: t.agent_id, state: "cancelled", output: null, errorCode: "CANCELLED_BY_CALLER" });
        return false;
      }
      if (t.root_task_id === taskId) {
        await db.query(
          `INSERT INTO ${this.schema}.execution_roots(root_task_id, organization_id)
           VALUES ($1, $2) ON CONFLICT (root_task_id) DO NOTHING`,
          [taskId, t.organization_id],
        );
      }
      await db.query(
        `UPDATE ${this.schema}.tasks
         SET state = 'running', runtime_invocation_id = COALESCE($2, runtime_invocation_id), updated_at = now()
         WHERE id = $1`,
        [taskId, invocationId ?? null],
      );
      await this.eventStore.record(db, {
        taskId,
        organizationId: t.organization_id,
        agentId: t.agent_id,
        eventKey: "run.started",
        kind: "run.started",
        payload: { conversationId: t.conversation_id },
        streamEvent: {
          type: "run.started",
          taskId,
          conversationId: t.conversation_id,
          state: "running",
          timestamp: new Date().toISOString(),
        },
      });
      return true;
    });
  }

  async updateState(taskId: string, state: TaskState): Promise<void> {
    await this.pool.query(
      `UPDATE ${this.schema}.tasks SET state = $2, updated_at = now() WHERE id = $1`,
      [taskId, state],
    );
  }

  async isCancelRequested(taskId: string): Promise<boolean> {
    const res = await this.pool.query<{ state: string }>(
      `SELECT state FROM ${this.schema}.tasks WHERE id = $1`,
      [taskId],
    );
    if (!res.rowCount) return true;
    return res.rows[0]!.state === "cancel_requested" || res.rows[0]!.state === "cancelled";
  }

  async appendConversationMessage(input: {
    organizationId: string;
    conversationId: string;
    taskId: string;
    role: "assistant" | "tool";
    content: string;
    toolCalls?: HarnessToolCall[];
    toolCallId?: string;
  }): Promise<void> {
    await transaction(this.pool, async (db) => {
      const conv = await db.query<{ next_sequence: string }>(
        `UPDATE ${this.schema}.conversations
         SET next_sequence = next_sequence + 1
         WHERE organization_id = $1 AND id = $2
         RETURNING next_sequence::text`,
        [input.organizationId, input.conversationId],
      );
      if (!conv.rowCount) return;
      const sequence = Number(conv.rows[0]!.next_sequence);
      await db.query(
        `INSERT INTO ${this.schema}.messages(
           id, conversation_id, organization_id, sequence, role, content, task_id, tool_calls, tool_call_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [
          randomUUID(),
          input.conversationId,
          input.organizationId,
          sequence,
          input.role,
          input.content,
          input.taskId,
          input.toolCalls ? JSON.stringify(input.toolCalls) : null,
          input.toolCallId ?? null,
        ],
      );
    });
  }

  async settle(input: {
    taskId: string;
    state: "completed" | "incomplete" | "refused" | "failed" | "cancelled" | "uncertain";
    output: string | null;
    errorCode: string | null;
  }): Promise<void> {
    await transaction(this.pool, async (db) => {
      const res = await db.query<{ organization_id: string; agent_id: string; root_task_id: string; parent_task_id: string | null; root_token_limit: number }>(
        `SELECT organization_id, agent_id, root_task_id, parent_task_id, root_token_limit
         FROM ${this.schema}.tasks WHERE id = $1 FOR UPDATE`,
        [input.taskId],
      );
      if (!res.rowCount) return;
      const row = res.rows[0]!;
      await this.markSettledInTx(db, {
        taskId: input.taskId,
        organizationId: row.organization_id,
        agentId: row.agent_id,
        state: input.state,
        output: input.output,
        errorCode: input.errorCode,
      });

      if (row.root_task_id === input.taskId) {
        await db.query(
          `DELETE FROM ${this.schema}.execution_roots WHERE root_task_id = $1`,
          [row.root_task_id],
        );
      } else if (row.parent_task_id) {
        await db.query(
          `UPDATE ${this.schema}.execution_roots
           SET child_reserved_tokens = GREATEST(0, child_reserved_tokens - $2)
           WHERE root_task_id = $1`,
          [row.root_task_id, row.root_token_limit],
        );
      }
    });

    if (input.state === "completed") this.metrics?.inc("runsCompleted", 1);
    else if (input.state === "failed" || input.state === "uncertain") this.metrics?.inc("runsFailed", 1);
  }

  private async markSettledInTx(
    db: PoolClient,
    input: {
      taskId: string;
      organizationId: string;
      agentId: string;
      state: "completed" | "incomplete" | "refused" | "failed" | "cancelled" | "uncertain";
      output: string | null;
      errorCode: string | null;
    },
  ): Promise<void> {
    await db.query(
      `UPDATE ${this.schema}.tasks
       SET state = $2, output = $3, error_code = $4, allocation_released = true
       WHERE id = $1`,
      [input.taskId, input.state, input.output, input.errorCode],
    );
    await db.query(
      `UPDATE ${this.schema}.task_outbox SET dispatched_at = COALESCE(dispatched_at, now()) WHERE task_id = $1`,
      [input.taskId],
    );
    await this.eventStore.record(db, {
      taskId: input.taskId,
      organizationId: input.organizationId,
      agentId: input.agentId,
      eventKey: `run.settled:${input.state}`,
      kind: "run.settled",
      payload: { state: input.state, output: input.output, errorCode: input.errorCode },
      streamEvent: {
        type: "run.settled",
        taskId: input.taskId,
        state: input.state,
        output: input.output,
        errorCode: input.errorCode,
        timestamp: new Date().toISOString(),
      },
    });
  }
}
