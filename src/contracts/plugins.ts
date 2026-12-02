import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import type { AuthenticatedCaller, CredentialScope } from "./applications";
import type { AgentConfiguration, TaskRecord } from "./execution";
import type { HarnessMessage, ModelUsage, ToolDefinition } from "./model-messages";
import type { RuntimeStreamEvent } from "./events";
import type { SandboxDriver } from "./executor";

export interface AuthProvider {
  authenticate(request: FastifyRequest, requiredScope: CredentialScope): Promise<AuthenticatedCaller>;
}

export interface EntitlementDecision {
  allowed: boolean;
  reasonCode?: string;
  maxTokensRemaining?: number;
}

export interface EntitlementsPort {
  checkRunAdmission(db: PoolClient, input: { organizationId: string; agentId: string; estimatedTokens: number }): Promise<EntitlementDecision>;
  recordRunUsage(db: PoolClient, input: { organizationId: string; taskId: string; usage: ModelUsage }): Promise<void>;
}

export interface AnalyticsSink {
  emit(event: {
    name: string;
    organizationId: string;
    taskId?: string;
    agentId?: string;
    payload?: Record<string, unknown>;
    timestamp: string;
  }): Promise<void>;
}

export type WorkerHeartbeatHook = (info: { workerId: string; status: "alive" | "stopping"; timestamp: string }) => Promise<void>;

export interface RegisteredToolContext {
  organizationId: string;
  taskId: string;
  agentId: string;
  operationId: string;
}

export interface RegisteredTool {
  definition: ToolDefinition;
  requiresApproval?: boolean;
  execute(args: Record<string, unknown>, context: RegisteredToolContext): Promise<{ ok: boolean; output: unknown; errorCode?: string }>;
}

export interface CapabilityProvider {
  id: string;
  toolsForAgent(input: { organizationId: string; agentId: string; configuration: AgentConfiguration }): Promise<RegisteredTool[]>;
}

export interface RedactionScopeProvider {
  id: string;
  resolveBlockedRecipients(db: Pool | PoolClient, input: { organizationId: string; taskId: string }): Promise<string[]>;
}

export interface KernelHooks {
  beforeModelCall?(input: {
    task: TaskRecord;
    step: number;
    messages: HarnessMessage[];
  }): Promise<{ additionalSystemInstructions?: string[] } | void>;
  afterTurn?(input: {
    task: TaskRecord;
    step: number;
    assistantContent: string;
    finishReason: string;
  }): Promise<{ quarantine?: boolean; reasonCode?: string } | void>;
  onStreamEvent?(event: RuntimeStreamEvent): Promise<void> | void;
}

export type RouteRegistrar = (app: FastifyInstance) => Promise<void> | void;

export interface AgentRuntimePlugins {
  auth?: AuthProvider;
  entitlements?: EntitlementsPort;
  analytics?: AnalyticsSink;
  workerHeartbeat?: WorkerHeartbeatHook;
  sandboxDriver?: SandboxDriver;
  capabilityProviders?: CapabilityProvider[];
  redactionScopes?: RedactionScopeProvider[];
  kernelHooks?: KernelHooks;
  routes?: RouteRegistrar[];
  schemaName?: string;
}
