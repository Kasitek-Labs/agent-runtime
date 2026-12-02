import { z } from "zod";

export const toolDefinitionSchema = z.strictObject({
  name: z.string().min(1).max(128),
  description: z.string().max(4000).default(""),
  parameters: z.record(z.string(), z.unknown()).default({ type: "object", properties: {} }),
  requiresApproval: z.boolean().optional(),
});
export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;

export const toolCallSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()),
});
export type HarnessToolCall = z.infer<typeof toolCallSchema>;

export const harnessMessageSchema = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("system"), content: z.string() }),
  z.strictObject({ role: z.literal("user"), content: z.string() }),
  z.strictObject({
    role: z.literal("assistant"),
    content: z.string(),
    tool_calls: z.array(toolCallSchema).optional(),
  }),
  z.strictObject({
    role: z.literal("tool"),
    tool_call_id: z.string().min(1),
    name: z.string().min(1).optional(),
    content: z.string(),
  }),
]);
export type HarnessMessage = z.infer<typeof harnessMessageSchema>;

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
}
