import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { AGENT_RUN_WORKFLOW, restateServiceName } from "../../contracts/restate-names";
import { transaction } from "../../infrastructure/database";
import type { RuntimeEventBus } from "../../infrastructure/event-bus";
import type { RestateClient } from "../../infrastructure/restate-client";

export interface OutboxDispatcherOptions {
  fallbackIntervalMs?: number;
  leaseDurationMs?: number;
  batchSize?: number;
}

/**
 * Push-based outbox dispatcher driven by PG LISTEN/NOTIFY (`onOutboxWakeup`),
 * with a low-frequency fallback safety sweep for reconnects / retries.
 */
export class OutboxDispatcher {
  private readonly instanceId = randomUUID();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribeWakeup: (() => void) | undefined;
  private draining = false;
  private stopped = true;
  private readonly fallbackMs: number;
  private readonly leaseMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly restate: RestateClient,
    private readonly eventBus?: RuntimeEventBus,
    options: OutboxDispatcherOptions = {},
  ) {
    this.fallbackMs = options.fallbackIntervalMs ?? 15_000;
    this.leaseMs = options.leaseDurationMs ?? 30_000;
    this.batchSize = options.batchSize ?? 16;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.eventBus) {
      this.unsubscribeWakeup = this.eventBus.onOutboxWakeup(() => {
        void this.drainOnce();
      });
    }
    this.timer = setInterval(() => {
      void this.drainOnce();
    }, this.fallbackMs);
    void this.drainOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.unsubscribeWakeup?.();
    this.unsubscribeWakeup = undefined;
  }

  async drainOnce(): Promise<number> {
    if (this.stopped || this.draining) return 0;
    this.draining = true;
    let dispatched = 0;
    try {
      const claimed = await transaction(this.pool, async (db) => {
        const res = await db.query<{ task_id: string }>(
          `SELECT task_id FROM ${this.schema}.task_outbox
           WHERE dispatched_at IS NULL
             AND available_at <= now()
             AND (lease_until IS NULL OR lease_until < now())
           ORDER BY available_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED`,
          [this.batchSize],
        );
        if (!res.rowCount) return [] as string[];
        const ids = res.rows.map((r) => r.task_id);
        await db.query(
          `UPDATE ${this.schema}.task_outbox
           SET lease_until = now() + ($2 || ' milliseconds')::interval,
               lease_owner = $3,
               attempts = attempts + 1
           WHERE task_id = ANY($1::uuid[])`,
          [ids, String(this.leaseMs), this.instanceId],
        );
        return ids;
      });

      for (const taskId of claimed) {
        if (this.stopped) break;
        try {
          const sent = await this.restate.sendWorkflow(
            restateServiceName(AGENT_RUN_WORKFLOW),
            taskId,
            "run",
            { taskId },
          );
          await this.pool.query(
            `UPDATE ${this.schema}.task_outbox SET dispatched_at = now(), lease_until = NULL WHERE task_id = $1`,
            [taskId],
          );
          if (sent.invocationId) {
            await this.pool.query(
              `UPDATE ${this.schema}.tasks SET runtime_invocation_id = $2 WHERE id = $1`,
              [taskId, sent.invocationId],
            );
          }
          dispatched += 1;
        } catch (err) {
          const code = err instanceof Error ? err.message.slice(0, 120) : "DISPATCH_ERROR";
          await this.pool.query(
            `UPDATE ${this.schema}.task_outbox
             SET available_at = now() + interval '5 seconds',
                 lease_until = NULL,
                 last_error_code = $2
             WHERE task_id = $1`,
            [taskId, code],
          );
        }
      }
      return dispatched;
    } finally {
      this.draining = false;
    }
  }
}
