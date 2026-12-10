import { describe, expect, it } from "vitest";
import {
  EVENT_SCHEMA_VERSION,
  createAgentRuntime,
  createScriptedModelAdapter,
  toPublicRunEvent,
  type RunEvent,
} from "../src/index.js";

describe("event schema versioning", () => {
  it("stamps streamed events with EVENT_SCHEMA_VERSION", async () => {
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "hello" }]),
    });
    const stream = runtime.stream(
      { id: "a", instructions: "help", model: { model: "scripted" } },
      { prompt: "hi" },
    );
    const events: RunEvent[] = [];
    for await (const event of stream) events.push(event);
    await stream.result;
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.schemaVersion).toBe(EVENT_SCHEMA_VERSION);
    }
  });

  it("toPublicRunEvent stamps unstamped events and drops internal ones", () => {
    const unstamped: RunEvent = {
      type: "run.started",
      runId: "r1",
      agentId: "a1",
      timestampMs: 123,
    };
    expect(toPublicRunEvent(unstamped)?.schemaVersion).toBe(EVENT_SCHEMA_VERSION);

    const stamped: RunEvent = { ...unstamped, schemaVersion: 99 };
    expect(toPublicRunEvent(stamped)?.schemaVersion).toBe(99);
  });
});
