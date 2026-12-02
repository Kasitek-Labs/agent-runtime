import type { Pool, PoolClient } from "pg";
import type { RuntimeStreamEvent } from "../contracts/events";
import type { AnalyticsSink } from "../contracts/plugins";
import type { RuntimeEventBus } from "../infrastructure/event-bus";

type Db = Pool | PoolClient;

export class EventStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly eventBus?: RuntimeEventBus,
    private readonly analytics?: AnalyticsSink,
  ) {}

  async record(
    db: Db | undefined,
    input: {
      taskId: string;
      organizationId: string;
      agentId?: string;
      eventKey: string;
      kind: string;
      payload?: Record<string, unknown>;
      streamEvent?: RuntimeStreamEvent;
    },
  ): Promise<number | undefined> {
    const target = db ?? this.pool;
    const res = await target.query<{ sequence: string }>(
      `INSERT INTO ${this.schema}.task_events(task_id, event_key, kind, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (task_id, event_key) DO NOTHING
       RETURNING sequence::text`,
      [input.taskId, input.eventKey, input.kind, JSON.stringify(input.payload ?? {})],
    );
    const seq = res.rows[0] ? Number(res.rows[0].sequence) : undefined;
    if (input.streamEvent && this.eventBus) {
      this.eventBus.publishLive(input.taskId, { ...input.streamEvent, ...(seq ? { sequence: seq } : {}) });
    }
    if (this.analytics) {
      void this.analytics.emit({
        name: input.kind,
        organizationId: input.organizationId,
        taskId: input.taskId,
        agentId: input.agentId,
        payload: input.payload,
        timestamp: new Date().toISOString(),
      }).catch(() => {});
    }
    return seq;
  }

  emitLiveDelta(taskId: string, event: RuntimeStreamEvent): void {
    this.eventBus?.publishLive(taskId, event);
  }
}
