import { z } from "zod";
import {
  canonicalJson,
  PlatformError,
  principalSchema,
  storagePositiveInteger,
  taskStateSchema,
  type InitiatingPrincipal,
} from "./primitives";
import { modelGenerationSchema, modelProtocolSchema } from "./model-providers";

export const SHARED_HARNESS_RELEASE = "shared-protocol-v1";

export const grantOperationSchema = z.enum([
  "knowledge.read",
  "model.reply",
  "memory.read",
  "memory.propose",
  "delegation.execute",
  "sandbox.execute",
  "artifact.read",
  "artifact.write",
  "connected.read",
  "connected.execute",
  "skill.read",
  "tasks.read",
  "tasks.cancel",
]);
export type GrantOperation = z.infer<typeof grantOperationSchema>;

export const modelSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("organization_default") }),
  z.strictObject({
    kind: z.literal("connection_model"),
    connectionId: z.uuid(),
    modelId: z.string().min(1).max(256),
    generation: modelGenerationSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("inline_provider"),
    providerId: z.string().min(1).max(120),
    modelId: z.string().min(1).max(256),
    protocol: modelProtocolSchema.optional(),
    endpoint: z.string().url().optional(),
    generation: modelGenerationSchema.optional(),
  }),
]);

export const agentConfigurationSchema = z.strictObject({
  program: z
    .strictObject({
      id: z.string().min(1).max(120).default("tool-directed"),
      version: z.string().min(1).max(32).default("1"),
    })
    .default({ id: "tool-directed", version: "1" }),
  executionKind: z.enum(["agent", "business", "workspace"]).default("agent"),
  instructions: z.string().min(1).max(32000),
  model: z
    .strictObject({
      selection: modelSelectionSchema.default({ kind: "organization_default" }),
      maxCostMicros: z.number().int().nonnegative().nullable().default(null),
      maxInputBytes: z.number().int().positive().max(262144).default(65536),
      maxOutputTokens: z.number().int().positive().max(65536).default(4096),
      maxDurationSeconds: z.number().int().positive().max(3600).default(120),
    })
    .default({
      selection: { kind: "organization_default" },
      maxCostMicros: null,
      maxInputBytes: 65536,
      maxOutputTokens: 4096,
      maxDurationSeconds: 120,
    }),
  sourceRevisionIds: z.array(z.uuid()).max(50).default([]),
  connectedToolBindingIds: z.array(z.uuid()).max(32).default([]),
  tools: z.array(z.string().min(1).max(128)).max(64).default([]),
  toolsRequiringApproval: z.array(z.string().min(1).max(128)).max(64).default([]),
  skillIds: z.array(z.uuid()).max(32).default([]),
  memory: z
    .strictObject({
      enabled: z.boolean().default(false),
      ttlSeconds: z.number().int().positive().optional(),
    })
    .default({ enabled: false }),
  context: z
    .strictObject({
      mode: z.enum(["automatic", "explicit"]).default("automatic"),
      maxInputTokens: z.number().int().min(2048).max(1048576).optional(),
    })
    .default({ mode: "automatic" }),
  capabilities: z
    .strictObject({
      delegation: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
      sandbox: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
    })
    .default({
      delegation: { enabled: false },
      sandbox: { enabled: false },
    }),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type AgentConfiguration = z.infer<typeof agentConfigurationSchema>;

export const executionGrantSchema = z.strictObject({
  id: z.uuid(),
  organizationId: z.uuid(),
  resourceId: z.string().min(1).max(256),
  callerClientId: z.string().min(1).max(128),
  principal: principalSchema,
  applicationCredentialId: z.uuid().nullable().default(null),
  versionId: z.uuid(),
  operations: z.array(grantOperationSchema).min(1).max(32),
  sourceRevisionIds: z.array(z.uuid()).max(50).default([]),
  connectedToolBindingIds: z.array(z.uuid()).max(32).default([]),
  maxInputBytes: storagePositiveInteger,
  maxOutputTokens: storagePositiveInteger,
  maxContextTokens: storagePositiveInteger,
  rootTokenLimit: storagePositiveInteger.nullable().default(null),
  expiresAt: z.iso.datetime({ offset: true }),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type ExecutionGrant = z.infer<typeof executionGrantSchema>;

export interface AdmissionAuthority {
  organizationId: string;
  resourceId: string;
  callerClientId: string;
  principal: InitiatingPrincipal;
}

export function assertGrantAuthority(
  grant: ExecutionGrant,
  authority: AdmissionAuthority,
  versionId: string,
  configuration: AgentConfiguration,
  now = new Date(),
): void {
  if (grant.revokedAt !== null || new Date(grant.expiresAt).getTime() <= now.getTime()) {
    throw new PlatformError("GRANT_INACTIVE", 403, "Execution authorization has expired or was revoked");
  }
  if (
    grant.organizationId !== authority.organizationId ||
    grant.resourceId !== authority.resourceId ||
    grant.callerClientId !== authority.callerClientId ||
    canonicalJson(grant.principal) !== canonicalJson(authority.principal) ||
    grant.versionId !== versionId
  ) {
    throw new PlatformError("GRANT_SCOPE_DENIED", 403, "Execution authorization does not cover this request");
  }
  const hasConnected = configuration.connectedToolBindingIds.length > 0;
  const hasSources = configuration.sourceRevisionIds.length > 0;
  if (
    !grant.operations.includes("model.reply") ||
    (hasSources && !grant.operations.includes("knowledge.read")) ||
    configuration.sourceRevisionIds.some((id) => !grant.sourceRevisionIds.includes(id)) ||
    (hasConnected && !grant.operations.includes("connected.read")) ||
    configuration.connectedToolBindingIds.some((id) => !grant.connectedToolBindingIds.includes(id)) ||
    configuration.model.maxInputBytes > grant.maxInputBytes ||
    configuration.model.maxOutputTokens > grant.maxOutputTokens ||
    (configuration.context.maxInputTokens ?? 0) > grant.maxContextTokens ||
    (configuration.capabilities.delegation.enabled && !grant.operations.includes("delegation.execute")) ||
    (configuration.capabilities.sandbox.enabled &&
      (!grant.operations.includes("sandbox.execute") ||
        !grant.operations.includes("artifact.read") ||
        !grant.operations.includes("artifact.write"))) ||
    (configuration.memory.enabled &&
      (!grant.operations.includes("memory.read") || !grant.operations.includes("memory.propose")))
  ) {
    throw new PlatformError("GRANT_CAPABILITY_DENIED", 403, "Execution exceeds granted capabilities or limits");
  }
}

export interface TaskRecord {
  id: string;
  organization_id: string;
  agent_id: string;
  resource_id: string;
  caller_client_id: string;
  principal: InitiatingPrincipal;
  version_id: string;
  grant_id: string;
  conversation_id: string;
  request_key: string;
  request_digest: string;
  input: string;
  state: z.infer<typeof taskStateSchema>;
  execution_purpose: string;
  turn_sequence: number;
  harness_release: string;
  root_task_id: string;
  parent_task_id: string | null;
  depth: number;
  delegation_operation_id: string | null;
  effective_configuration: AgentConfiguration | null;
  tokens_used: number;
  tokens_reserved: number;
  model_calls: number;
  tool_calls: number;
  deadline_at: string;
  control_generation: number;
  runtime_invocation_id: string | null;
  output: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

export interface Execution {
  task: TaskRecord;
  configuration: AgentConfiguration;
  grant: ExecutionGrant;
}
