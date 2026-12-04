import { describe, expect, it } from "vitest";
import {
  DEFAULT_CREDENTIAL_PATTERNS,
  createAgentRuntime,
  createScriptedModelAdapter,
  type RunEvent,
  type TelemetrySink,
  type ToolDefinition,
} from "../src/index.js";

describe("Streaming credential redaction and TelemetrySink hooks", () => {
  it("scrubs secrets split across streaming chunks, tool results, and final state without breaking JSON", async () => {
    const apiKey = "sk-supersecretkey1234567890";
    const leakyTool: ToolDefinition = {
      name: "read_env",
      description: "Read env",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({
        status: "ok",
        token: apiKey,
        note: "Bearer tok_abcdefghijklmnop",
      }),
    };

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "t1", name: "read_env", arguments: {} }] },
      {
        // Split the secret right across chunk boundaries
        content: `Key is ${apiKey} end.`,
        chunks: ["Key is sk-super", "secretkey123", "4567890 end."],
      },
    ]);

    const spans: Array<{ name: string; ended: boolean }> = [];
    const metrics: Array<{ name: string; value: number }> = [];
    const telemetry: TelemetrySink = {
      onSpanStart(name) {
        const entry = { name, ended: false };
        spans.push(entry);
        return {
          end() {
            entry.ended = true;
          },
        };
      },
      onMetric(name, value) {
        metrics.push({ name, value });
      },
    };

    const events: RunEvent[] = [];
    const runtime = createAgentRuntime({ model, telemetry });

    const outcome = await runtime.run(
      {
        id: "redact-agent",
        instructions: "sys",
        model: { model: "scripted" },
        tools: [leakyTool],
        redaction: {
          secrets: [apiKey],
          patterns: DEFAULT_CREDENTIAL_PATTERNS,
          replacement: "[REDACTED]",
        },
      },
      { prompt: "Check env" },
      { onEvent: (e) => events.push(e) },
    );

    expect(outcome.status).toBe("Completed");

    const streamedText = events
      .filter((e): e is Extract<RunEvent, { type: "text.delta" }> => e.type === "text.delta")
      .map((e) => e.delta)
      .join("");
    expect(streamedText).toBe("Key is [REDACTED] end.");
    expect(streamedText).not.toContain("supersecret");

    const toolEvent = events.find((e) => e.type === "tool.completed");
    expect(toolEvent?.type === "tool.completed").toBe(true);
    if (toolEvent?.type === "tool.completed") {
      expect(toolEvent.result).toEqual({
        status: "ok",
        token: "[REDACTED]",
        note: "[REDACTED]",
      });
    }

    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Key is [REDACTED] end.");
      expect(JSON.stringify(outcome.state.messages)).not.toContain("supersecret");
    }

    expect(spans.map((s) => s.name)).toEqual([
      "context.build",
      "context.compaction",
      "model.generate",
      "tool.execute",
      "context.build",
      "context.compaction",
      "model.generate",
    ]);
    expect(spans.every((s) => s.ended)).toBe(true);
    expect(metrics.filter((m) => m.name === "runtime.turn.total_tokens")).toHaveLength(2);
  });

  it("flushes incrementally on long responses without leaking secrets across chunk boundaries", async () => {
    const longPrefix = "A".repeat(140) + " ";
    const longSuffix = " " + "Z".repeat(140);
    const secret = "ghp_1234567890abcdefghij123456";
    const full = `${longPrefix}${secret}${longSuffix}`;
    const chunks: string[] = [];
    for (let i = 0; i < full.length; i += 7) {
      chunks.push(full.slice(i, i + 7));
    }

    const model = createScriptedModelAdapter([{ content: full, chunks }]);
    const deltas: string[] = [];
    const outcome = await createAgentRuntime({ model }).run(
      {
        id: "long-redact",
        instructions: "sys",
        model: { model: "m" },
        redaction: { patterns: DEFAULT_CREDENTIAL_PATTERNS },
      },
      { prompt: "Go" },
      {
        onEvent: (e) => {
          if (e.type === "text.delta") deltas.push(e.delta);
        },
      },
    );

    expect(outcome.status).toBe("Completed");
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe(`${longPrefix}[REDACTED]${longSuffix}`);
  });
});
