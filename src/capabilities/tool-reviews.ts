import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PlatformError } from "../contracts/primitives";
import { approvalRequestDigest } from "../infrastructure/action-authority";
import { transaction } from "../infrastructure/database";
import { RestateClient } from "../infrastructure/restate-client";

export interface ToolReviewRecord {
  id: string;
  organizationId: string;
  taskId: string;
  rootTaskId: string;
  operationId: string;
  toolName: string;
  bindingId: string | null;
  bindingDigest: string;
  requestDigest: string;
  arguments: Record<string, unknown>;
  state: "pending" | "approved" | "rejected" | "claimed" | "completed" | "uncertain" | "invalidated" | "expired";
  decisionNote: string | null;
  awakeableId: string | null;
  expiresAt: string;
  approvedAt: string | null;
  createdAt: string;
}

export class ToolReviewStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly restate?: RestateClient,
  ) {}

  async createOrLoadReview(
    db: PoolClient,
    input: {
      organizationId: string;
      taskId: string;
      rootTaskId: string;
      operationId: string;
      toolName: string;
      bindingId?: string | null;
      bindingDigest: string;
      arguments: Record<string, unknown>;
      awakeableId: string;
      ttlMs?: number;
    },
  ): Promise<ToolReviewRecord> {
    const id = randomUUID();
    const requestDigest = approvalRequestDigest({
      toolName: input.toolName,
      bindingDigest: input.bindingDigest,
      arguments: input.arguments,
    });
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 3600_000));
    const res = await db.query(
      `INSERT INTO ${this.schema}.tool_invocation_reviews(
         id, organization_id, task_id, root_task_id, operation_id, tool_name,
         binding_id, binding_digest, request_digest, arguments, state, awakeable_id, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,'pending',$11,$12)
       ON CONFLICT (task_id, operation_id) DO UPDATE SET awakeable_id = EXCLUDED.awakeable_id
       RETURNING *`,
      [
        id,
        input.organizationId,
        input.taskId,
        input.rootTaskId,
        input.operationId,
        input.toolName,
        input.bindingId ?? null,
        input.bindingDigest,
        requestDigest,
        JSON.stringify(input.arguments),
        input.awakeableId,
        expiresAt,
      ],
    );
    return mapReview(res.rows[0]!);
  }

  async listPendingForTask(organizationId: string, taskId: string): Promise<ToolReviewRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM ${this.schema}.tool_invocation_reviews
       WHERE organization_id = $1 AND task_id = $2 AND state = 'pending'
       ORDER BY created_at ASC`,
      [organizationId, taskId],
    );
    return res.rows.map(mapReview);
  }

  async decideReview(input: {
    organizationId: string;
    reviewId: string;
    reviewerAccountId?: string;
    decision: "approved" | "rejected";
    expectedRequestDigest?: string;
    note?: string;
  }): Promise<ToolReviewRecord> {
    const decided = await transaction(this.pool, async (db) => {
      const existing = await db.query(
        `SELECT * FROM ${this.schema}.tool_invocation_reviews
         WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [input.reviewId, input.organizationId],
      );
      if (!existing.rowCount) {
        throw new PlatformError("REVIEW_NOT_FOUND", 404, "Tool approval review not found");
      }
      const row = mapReview(existing.rows[0]!);
      if (row.state !== "pending") {
        throw new PlatformError("REVIEW_ALREADY_DECIDED", 409, `Review is already ${row.state}`);
      }
      if (new Date(row.expiresAt).getTime() <= Date.now()) {
        await db.query(`UPDATE ${this.schema}.tool_invocation_reviews SET state = 'expired' WHERE id = $1`, [row.id]);
        throw new PlatformError("REVIEW_EXPIRED", 409, "Tool approval review has expired");
      }
      if (input.expectedRequestDigest && input.expectedRequestDigest !== row.requestDigest) {
        throw new PlatformError(
          "REVIEW_DIGEST_MISMATCH",
          409,
          "Tool approval request digest does not match the pending invocation",
        );
      }

      const upd = await db.query(
        `UPDATE ${this.schema}.tool_invocation_reviews
         SET state = $2,
             reviewer_account_id = COALESCE($3, reviewer_account_id),
             decision_note = $4,
             approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE NULL END
         WHERE id = $1
         RETURNING *`,
        [row.id, input.decision, input.reviewerAccountId ?? null, input.note ?? null],
      );
      return mapReview(upd.rows[0]!);
    });

    if (decided.awakeableId && this.restate) {
      await this.restate.resolveAwakeable(decided.awakeableId, {
        decision: decided.state,
        requestDigest: decided.requestDigest,
        note: decided.decisionNote,
      }).catch(() => {});
    }

    return decided;
  }
}

function mapReview(r: Record<string, unknown>): ToolReviewRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    taskId: String(r.task_id),
    rootTaskId: String(r.root_task_id),
    operationId: String(r.operation_id),
    toolName: String(r.tool_name),
    bindingId: r.binding_id ? String(r.binding_id) : null,
    bindingDigest: String(r.binding_digest),
    requestDigest: String(r.request_digest),
    arguments: (r.arguments ?? {}) as Record<string, unknown>,
    state: r.state as ToolReviewRecord["state"],
    decisionNote: r.decision_note ? String(r.decision_note) : null,
    awakeableId: r.awakeable_id ? String(r.awakeable_id) : null,
    expiresAt: new Date(String(r.expires_at)).toISOString(),
    approvedAt: r.approved_at ? new Date(String(r.approved_at)).toISOString() : null,
    createdAt: new Date(String(r.created_at)).toISOString(),
  };
}
