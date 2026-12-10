import { EVENT_SCHEMA_VERSION, type RunEvent } from "../contracts/index.js";

/**
 * Drop control-plane events before they reach an end-user surface.
 *
 * Budget/limit events are intentionally internal. The server decides whether
 * to resume, extend, or render a normal product message.
 */
export function toPublicRunEvent(event: RunEvent): RunEvent | undefined {
  if ("internal" in event && event.internal === true) return undefined;
  return event.schemaVersion === undefined
    ? { ...event, schemaVersion: EVENT_SCHEMA_VERSION }
    : event;
}

export function toPublicRunEvents(events: Iterable<RunEvent>): RunEvent[] {
  const out: RunEvent[] = [];
  for (const event of events) {
    const publicEvent = toPublicRunEvent(event);
    if (publicEvent) out.push(publicEvent);
  }
  return out;
}
