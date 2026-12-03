import type {
  JsonObject,
  JsonValue,
  TelemetrySink,
  TelemetrySpan,
} from "../../contracts/index.js";

export interface OtelSpanLike {
  setAttribute(key: string, value: string | number | boolean): void;
  setStatus?(status: { code: "ERROR" | "OK"; message?: string }): void;
  end(): void;
}

export interface OtelTracerLike {
  startSpan(name: string, options?: { attributes?: Record<string, string | number | boolean> }): OtelSpanLike;
}

function toAttributes(attributes?: JsonObject): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    } else if (value !== null && value !== undefined) {
      out[key] = JSON.stringify(value as JsonValue);
    }
  }
  return out;
}

/**
 * Adapt a minimal OpenTelemetry-compatible tracer to the runtime TelemetrySink.
 * The host passes its tracer/meter; the runtime stays dependency-free.
 */
export function createOpenTelemetrySink(tracer: OtelTracerLike): TelemetrySink {
  return {
    onSpanStart(name, attributes): TelemetrySpan {
      const span = tracer.startSpan(name, { attributes: toAttributes(attributes) });
      return {
        end(endAttributes?: JsonObject) {
          for (const [key, value] of Object.entries(toAttributes(endAttributes))) {
            span.setAttribute(key, value);
          }
          span.end();
        },
      };
    },
  };
}
