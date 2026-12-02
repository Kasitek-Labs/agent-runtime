import type { Pool } from "pg";
import type { RestateClient } from "../infrastructure/restate-client";

export class RuntimeReaper {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly restate?: RestateClient,
    private readonly intervalMs = 60_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce().catch(() => {});
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async sweepOnce(): Promise<{ expiredReviews: number; releasedStaleRoots: number }> {
    const expired = await this.pool.query<{ id: string; awakeable_id: string | null }>(
      `UPDATE ${this.schema}.tool_invocation_reviews
       SET state = 'expired'
       WHERE state = 'pending' AND expires_at <= now()
       RETURNING id, awakeable_id`,
    );
    if (this.restate) {
      for (const row of expired.rows) {
        if (row.awakeable_id) {
          await this.restate
            .resolveAwakeable(row.awakeable_id, { decision: "rejected", note: "REVIEW_EXPIRED" })
            .catch(() => {});
        }
      }
    }

    const staleRoots = await this.pool.query(
      `DELETE FROM ${this.schema}.execution_roots er
       USING ${this.schema}.tasks t
       WHERE t.id = er.root_task_id
         AND (
           t.state IN ('completed', 'incomplete', 'refused', 'failed', 'cancelled', 'uncertain')
           OR t.deadline_at < now() - interval '1 hour'
         )`,
    );

    return {
      expiredReviews: expired.rowCount ?? 0,
      releasedStaleRoots: staleRoots.rowCount ?? 0,
    };
  }
}
