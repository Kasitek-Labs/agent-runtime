import { z } from "zod";

export const modelProtocolSchema = z.enum([
  "openai_chat_completions",
  "openai_responses",
  "anthropic_messages",
  "google_generate_content",
]);
export type ModelProtocol = z.infer<typeof modelProtocolSchema>;

export const modelRoleSchema = z.enum(["primary", "compaction", "delegated"]);
export type ModelRole = z.infer<typeof modelRoleSchema>;

export const providerAuthSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("bearer") }),
  z.strictObject({ kind: z.literal("header"), headerName: z.string().min(1).max(64) }),
]);
export type ProviderAuth = z.infer<typeof providerAuthSchema>;

export const modelCapabilitiesSchema = z.strictObject({
  tools: z.boolean().default(true),
  streaming: z.boolean().default(true),
  reasoning: z.boolean().default(false),
  vision: z.boolean().default(false),
});

export const modelDescriptorSchema = z.strictObject({
  id: z.string().min(1).max(256),
  providerId: z.string().min(1).max(120),
  protocol: modelProtocolSchema,
  revision: z.string().min(1).max(64).default("1"),
  contextTokens: z.number().int().positive().nullable().default(128000),
  maxInputTokens: z.number().int().positive().nullable().default(120000),
  maxOutputTokens: z.number().int().positive().nullable().default(16384),
  capabilities: modelCapabilitiesSchema.default({ tools: true, streaming: true, reasoning: false, vision: false }),
});
export type ModelDescriptor = z.infer<typeof modelDescriptorSchema>;

export const modelGenerationSchema = z.strictObject({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  reasoningEffort: z.enum(["none", "low", "medium", "high"]).optional(),
});
export type ModelGeneration = z.infer<typeof modelGenerationSchema>;

export const resolvedModelRouteSchema = z.strictObject({
  connectionId: z.uuid().nullable(),
  providerId: z.string().min(1).max(120),
  protocol: modelProtocolSchema,
  endpoint: z.string().url(),
  modelId: z.string().min(1).max(256),
  auth: providerAuthSchema,
  credentialRevision: z.number().int().positive().default(1),
  role: modelRoleSchema.default("primary"),
  generation: modelGenerationSchema.default({}),
  maxInputBytes: z.number().int().positive().default(65536),
  maxOutputTokens: z.number().int().positive().default(8192),
  maxCallDurationMs: z.number().int().positive().default(120000),
  maxResponseBytes: z.number().int().positive().default(4 * 1024 * 1024),
});
export type ResolvedModelRoute = z.infer<typeof resolvedModelRouteSchema>;
