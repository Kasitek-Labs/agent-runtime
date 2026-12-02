import type { FastifyReply, FastifyRequest } from "fastify";
import type { RuntimeStreamEvent } from "../../contracts/events";
import type { RuntimeEventBus } from "../../infrastructure/event-bus";
import type { RunService } from "../../platform/runs/run-service";

const TERMINAL_STATES = new Set(["completed", "incomplete", "refused", "failed", "cancelled", "uncertain"]);

function formatSseFrame(event: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

export async function streamRunEventsSse(input: {
  request: FastifyRequest;
  reply: FastifyReply;
  organizationId: string;
  taskId: string;
  runService: RunService;
  eventBus: RuntimeEventBus;
}): Promise<void> {
  const { request, reply, organizationId, taskId, runService, eventBus } = input;
  const snapshot = await runService.getSnapshot(organizationId, taskId);

  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const lastEventHeader = request.headers["last-event-id"];
  const afterQuery = (request.query as Record<string, string | undefined>)?.afterSequence;
  let lastSequence = Math.max(0, Number(afterQuery ?? lastEventHeader ?? 0) || 0);
  let closed = false;

  const writeFrame = (eventName: string, payload: unknown, id?: number) => {
    if (closed) return;
    reply.raw.write(formatSseFrame(eventName, payload, id));
  };

  // Send initial snapshot immediately
  writeFrame("snapshot", {
    type: "snapshot",
    taskId: snapshot.taskId,
    state: snapshot.state,
    output: snapshot.output,
    errorCode: snapshot.errorCode,
    updatedAt: snapshot.updatedAt,
  });

  // Replay durable missed events after cursor
  let sentSettled = false;
  const initialEvents = await eventBus.readEventsAfter(taskId, lastSequence, 500);
  for (const row of initialEvents) {
    lastSequence = Math.max(lastSequence, row.sequence);
    writeFrame(row.kind, { ...row.payload, taskId: row.taskId, sequence: row.sequence, timestamp: row.createdAt }, row.sequence);
    if (row.kind === "run.settled") {
      sentSettled = true;
    }
  }

  if (TERMINAL_STATES.has(snapshot.state)) {
    if (!sentSettled) {
      writeFrame("run.settled", {
        type: "run.settled",
        taskId: snapshot.taskId,
        state: snapshot.state,
        output: snapshot.output,
        errorCode: snapshot.errorCode,
        timestamp: snapshot.updatedAt,
      });
    }
    reply.raw.end();
    return;
  }

  let flushing = false;
  const flushPersisted = async () => {
    if (closed || flushing) return;
    flushing = true;
    try {
      const rows = await eventBus.readEventsAfter(taskId, lastSequence, 200);
      for (const row of rows) {
        lastSequence = Math.max(lastSequence, row.sequence);
        writeFrame(row.kind, { ...row.payload, taskId: row.taskId, sequence: row.sequence, timestamp: row.createdAt }, row.sequence);
        if (row.kind === "run.settled") {
          cleanup();
          reply.raw.end();
          return;
        }
      }
    } finally {
      flushing = false;
    }
  };

  const unsubLive = eventBus.subscribeLive(taskId, (evt: RuntimeStreamEvent & { sequence?: number }) => {
    if (evt.type === "text.delta" || evt.type === "text.retracted") {
      writeFrame(evt.type, evt);
    }
  });

  const unsubPg = eventBus.subscribePersistedSignal(taskId, () => {
    void flushPersisted();
  });

  const heartbeat = setInterval(() => {
    if (!closed) reply.raw.write(": ping\n\n");
  }, 15_000);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubLive();
    unsubPg();
  };

  request.raw.on("close", cleanup);
  request.raw.on("aborted", cleanup);
}
