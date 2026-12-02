import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Client, type Pool } from "pg";
import type { RuntimeStreamEvent } from "../contracts/events";

export interface PersistedTaskEventRow {
  sequence: number;
  taskId: string;
  eventKey: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export type StreamListener = (event: RuntimeStreamEvent & { sequence?: number }) => void;

/**
 * EventBus combines Postgres LISTEN/NOTIFY (cross-process durable event & outbox wakeups)
 * with low-latency in-process pub/sub for live token deltas.
 */
export class RuntimeEventBus {
  private readonly instanceId = randomUUID();
  private readonly emitter = new EventEmitter();
  private listenClient: Client | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly connectionString: string,
    private readonly pool: Pool,
    private readonly schema: string,
  ) {
    this.emitter.setMaxListeners(1000);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectListener();
  }

  private async connectListener(): Promise<void> {
    if (this.stopped) return;
    try {
      const client = new Client({ connectionString: this.connectionString, application_name: "runtime-event-bus" });
      await client.connect();
      client.on("notification", (msg) => {
        if (msg.channel === "runtime_task_event" && msg.payload) {
          const [taskId, seqStr] = msg.payload.split(":");
          if (taskId) {
            this.emitter.emit(`pg_event:${taskId}`, Number(seqStr || 0));
          }
        } else if (msg.channel === "runtime_task_outbox" && msg.payload) {
          this.emitter.emit("outbox_wakeup", msg.payload);
        } else if (msg.channel === "runtime_tool_review" && msg.payload) {
          const [taskId, reviewId, state] = msg.payload.split(":");
          if (taskId) {
            this.emitter.emit(`review:${taskId}`, { reviewId, state });
          }
        } else if (msg.channel === "runtime_task_delta" && msg.payload) {
          try {
            const parsed = JSON.parse(msg.payload) as {
              o?: string;
              t?: string;
              e?: RuntimeStreamEvent & { sequence?: number };
            };
            if (parsed.o && parsed.o === this.instanceId) return;
            if (parsed.t && parsed.e) {
              this.emitter.emit(`live:${parsed.t}`, parsed.e);
            }
          } catch {
            // ignore malformed live delta payload
          }
        }
      });
      client.on("error", () => {
        this.scheduleReconnect();
      });
      client.on("end", () => {
        this.scheduleReconnect();
      });
      await client.query("LISTEN runtime_task_event");
      await client.query("LISTEN runtime_task_outbox");
      await client.query("LISTEN runtime_tool_review");
      await client.query("LISTEN runtime_task_delta");
      this.listenClient = client;
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.listenClient) {
      try {
        void this.listenClient.end();
      } catch {
        // ignore
      }
      this.listenClient = undefined;
    }
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectListener();
    }, 1000);
  }

  publishLive(taskId: string, event: RuntimeStreamEvent & { sequence?: number }): void {
    this.emitter.emit(`live:${taskId}`, event);
    if (event.type !== "text.delta" && event.type !== "text.retracted") {
      return;
    }
    if (this.stopped) return;
    if (event.type === "text.delta" && event.delta.length > 2500) {
      for (let i = 0; i < event.delta.length; i += 2500) {
        const chunk: RuntimeStreamEvent = { ...event, delta: event.delta.slice(i, i + 2500) };
        const payload = JSON.stringify({ o: this.instanceId, t: taskId, e: chunk });
        void this.pool.query("SELECT pg_notify('runtime_task_delta', $1)", [payload]).catch(() => {});
      }
      return;
    }
    const payload = JSON.stringify({ o: this.instanceId, t: taskId, e: event });
    if (Buffer.byteLength(payload, "utf8") <= 7500) {
      void this.pool.query("SELECT pg_notify('runtime_task_delta', $1)", [payload]).catch(() => {});
    }
  }

  subscribeLive(taskId: string, listener: StreamListener): () => void {
    const channel = `live:${taskId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  subscribePersistedSignal(taskId: string, listener: (sequence: number) => void): () => void {
    const channel = `pg_event:${taskId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  onOutboxWakeup(listener: (taskId: string) => void): () => void {
    this.emitter.on("outbox_wakeup", listener);
    return () => this.emitter.off("outbox_wakeup", listener);
  }

  onToolReviewChange(taskId: string, listener: (info: { reviewId?: string; state?: string }) => void): () => void {
    const channel = `review:${taskId}`;
    this.emitter.on(channel, listener);
    return () => this.emitter.off(channel, listener);
  }

  async readEventsAfter(taskId: string, afterSequence = 0, limit = 200): Promise<PersistedTaskEventRow[]> {
    const res = await this.pool.query<{
      sequence: string;
      task_id: string;
      event_key: string;
      kind: string;
      payload: Record<string, unknown>;
      created_at: Date;
    }>(
      `SELECT sequence::text, task_id, event_key, kind, payload, created_at
       FROM ${this.schema}.task_events
       WHERE task_id = $1 AND sequence > $2
       ORDER BY sequence ASC
       LIMIT $3`,
      [taskId, afterSequence, limit],
    );
    return res.rows.map((r) => ({
      sequence: Number(r.sequence),
      taskId: r.task_id,
      eventKey: r.event_key,
      kind: r.kind,
      payload: r.payload ?? {},
      createdAt: r.created_at.toISOString(),
    }));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.listenClient) {
      try {
        await this.listenClient.end();
      } catch {
        // ignore
      }
      this.listenClient = undefined;
    }
    this.emitter.removeAllListeners();
  }
}
