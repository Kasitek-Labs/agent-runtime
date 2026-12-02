import { createHash } from "node:crypto";
import { z } from "zod";

export class PlatformError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "PlatformError";
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",") + "}";
}

export function requestDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export const storagePositiveInteger = z.number().int().positive();

export const taskStateSchema = z.enum([
  "accepted",
  "running",
  "waiting_children",
  "waiting_authority",
  "waiting_review",
  "reconciling",
  "cancel_requested",
  "completed",
  "incomplete",
  "refused",
  "failed",
  "cancelled",
  "uncertain",
]);
export type TaskState = z.infer<typeof taskStateSchema>;

export const terminalTaskStates = new Set<TaskState>([
  "completed",
  "incomplete",
  "refused",
  "failed",
  "cancelled",
  "uncertain",
]);

const transitions: Record<TaskState, Set<TaskState>> = {
  accepted: new Set(["running", "cancel_requested", "failed", "cancelled", "uncertain"]),
  running: new Set([
    "waiting_children",
    "waiting_authority",
    "waiting_review",
    "reconciling",
    "cancel_requested",
    "completed",
    "incomplete",
    "refused",
    "failed",
    "cancelled",
    "uncertain",
  ]),
  waiting_children: new Set([
    "running",
    "waiting_authority",
    "cancel_requested",
    "completed",
    "incomplete",
    "failed",
    "cancelled",
    "uncertain",
  ]),
  waiting_review: new Set([
    "running",
    "reconciling",
    "cancel_requested",
    "completed",
    "incomplete",
    "refused",
    "failed",
    "cancelled",
    "uncertain",
  ]),
  reconciling: new Set(["running", "cancel_requested", "completed", "incomplete", "failed", "cancelled", "uncertain"]),
  waiting_authority: new Set([
    "running",
    "waiting_review",
    "reconciling",
    "cancel_requested",
    "failed",
    "cancelled",
    "incomplete",
    "uncertain",
    "refused",
  ]),
  cancel_requested: new Set(["completed", "incomplete", "refused", "failed", "cancelled", "uncertain"]),
  completed: new Set(),
  incomplete: new Set(),
  refused: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  uncertain: new Set(),
};

export function assertTaskTransition(from: TaskState, to: TaskState): void {
  if (from !== to && !transitions[from].has(to)) {
    throw new PlatformError("INVALID_TASK_TRANSITION", 409, `Cannot move task from ${from} to ${to}`);
  }
}

export const principalSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("human"), accountId: z.uuid() }),
  z.strictObject({ kind: z.literal("api_key"), keyId: z.uuid(), accountId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal("application"), applicationId: z.uuid(), subject: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal("automation"), scheduleId: z.uuid() }),
]);
export type InitiatingPrincipal = z.infer<typeof principalSchema>;


export function buildSearchTsQuery(input: string): string {
  const tokens = input
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !["the", "and", "for", "with", "that", "this", "from", "what", "how", "does", "are", "was", "were", "can", "you"].includes(t))
    .slice(0, 12);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `${t}:*`).join(" | ");
}
