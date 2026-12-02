import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PlatformError } from "../../contracts/primitives";
import type { AuthenticatedCaller, CredentialScope } from "../../contracts/applications";
import { agentConfigurationSchema } from "../../contracts/execution";
import { modelProtocolSchema } from "../../contracts/model-providers";
import type { AuthProvider } from "../../contracts/plugins";
import type { RuntimeEventBus } from "../../infrastructure/event-bus";
import type { RuntimeMetrics } from "../../observability/metrics";
import type { MemoryStore } from "../../execution/memory/memory-store";
import { AccessStore, credentialScopeSchema } from "../../platform/access/access-store";
import type { AgentStore } from "../../platform/agents/agent-store";
import type { CapabilityConnectionStore } from "../../platform/capabilities/connection-store";
import type { ConversationStore } from "../../platform/conversations/conversation-store";
import type { KnowledgeStore } from "../../platform/knowledge/knowledge-store";
import type { ProviderStore } from "../../platform/providers/provider-store";
import type { RunService } from "../../platform/runs/run-service";
import { streamRunEventsSse } from "./sse";

export interface HttpRoutesDeps {
  schema: string;
  auth: AuthProvider;
  accessStore: AccessStore;
  agentStore: AgentStore;
  providerStore: ProviderStore;
  connectionStore: CapabilityConnectionStore;
  knowledgeStore: KnowledgeStore;
  memoryStore: MemoryStore;
  conversationStore: ConversationStore;
  runService: RunService;
  eventBus: RuntimeEventBus;
  metrics: RuntimeMetrics;
  checkReady: () => Promise<{ ok: boolean; postgres: boolean; schema: string }>;
}

export function registerRuntimeHttpRoutes(app: FastifyInstance, deps: HttpRoutesDeps): void {
  const auth = async (req: Parameters<AuthProvider["authenticate"]>[0], scope: CredentialScope): Promise<AuthenticatedCaller> => {
    return deps.auth.authenticate(req, scope);
  };

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof PlatformError) {
      return reply.code(error.status).send({
        error: { code: error.code, message: error.message, details: error.details },
      });
    }
    if (error instanceof z.ZodError) {
      return reply.code(400).send({
        error: { code: "VALIDATION_ERROR", message: "Request validation failed", details: error.flatten() },
      });
    }
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    const message = error instanceof Error ? error.message : "Internal server error";
    return reply.code(status).send({ error: { code: "INTERNAL_ERROR", message } });
  });

  app.get("/health", async () => ({ ok: true, status: "healthy" }));

  app.get("/ready", async (_req, reply) => {
    const r = await deps.checkReady();
    if (!r.ok) return reply.code(503).send(r);
    return r;
  });

  app.get("/v1/metrics", async (req) => {
    await auth(req, "runs:read");
    return deps.metrics.snapshot();
  });

  // API Keys
  app.post("/v1/auth/keys", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const body = z.strictObject({
      name: z.string().min(1).max(120),
      scopes: z.array(credentialScopeSchema).optional(),
    }).parse(req.body ?? {});
    const created = await deps.accessStore.createApiKey({
      organizationId: caller.organizationId,
      accountId: caller.accountId,
      name: body.name,
      scopes: body.scopes,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/auth/keys", async (req) => {
    const caller = await auth(req, "connections:manage");
    return { keys: await deps.accessStore.listApiKeys(caller.organizationId) };
  });

  app.delete("/v1/auth/keys/:keyId", async (req) => {
    const caller = await auth(req, "connections:manage");
    const { keyId } = z.object({ keyId: z.uuid() }).parse(req.params);
    await deps.accessStore.revokeApiKey(caller.organizationId, keyId);
    return { revoked: true };
  });

  // Applications & Signing Keys
  app.post("/v1/applications", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const body = z.strictObject({
      name: z.string().min(1).max(120),
      agentIds: z.array(z.uuid()).optional(),
      scopes: z.array(credentialScopeSchema).optional(),
    }).parse(req.body ?? {});
    const created = await deps.accessStore.createApplication({
      organizationId: caller.organizationId,
      createdBy: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/applications", async (req) => {
    const caller = await auth(req, "connections:manage");
    return { applications: await deps.accessStore.listApplications(caller.organizationId) };
  });

  app.post("/v1/applications/:applicationId/signing-keys", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const { applicationId } = z.object({ applicationId: z.uuid() }).parse(req.params);
    const body = z.strictObject({ publicKeyPem: z.string().min(32).max(4096) }).parse(req.body ?? {});
    const created = await deps.accessStore.registerSigningKey({
      organizationId: caller.organizationId,
      applicationId,
      createdBy: caller.accountId,
      publicKeyPem: body.publicKeyPem,
    });
    return reply.code(201).send(created);
  });

  // Model Providers
  app.post("/v1/providers", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const body = z.strictObject({
      providerId: z.string().min(1).max(120),
      name: z.string().min(1).max(120),
      endpoint: z.string().url(),
      protocol: modelProtocolSchema,
      apiKey: z.string().min(8),
      models: z.array(z.string().min(1)).optional(),
      setAsDefaultModel: z.string().min(1).optional(),
    }).parse(req.body ?? {});
    const created = await deps.providerStore.createConnection({
      organizationId: caller.organizationId,
      createdBy: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/providers", async (req) => {
    const caller = await auth(req, "agents:read");
    return { providers: await deps.providerStore.listConnections(caller.organizationId) };
  });

  app.post("/v1/providers/default", async (req) => {
    const caller = await auth(req, "connections:manage");
    const body = z.strictObject({ connectionId: z.uuid(), modelId: z.string().min(1) }).parse(req.body ?? {});
    await deps.providerStore.setDefaultModel({
      organizationId: caller.organizationId,
      updatedBy: caller.accountId,
      ...body,
    });
    return { updated: true };
  });

  // Capability Connections (MCP / OpenAPI / HTTP)
  app.post("/v1/connections", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const body = z.strictObject({
      kind: z.enum(["mcp", "openapi", "http"]),
      name: z.string().min(1).max(120),
      endpoint: z.string().url(),
      authorizationSecret: z.string().min(8).optional(),
    }).parse(req.body ?? {});
    const created = await deps.connectionStore.createConnection({
      organizationId: caller.organizationId,
      createdBy: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/connections", async (req) => {
    const caller = await auth(req, "agents:read");
    return { connections: await deps.connectionStore.listConnections(caller.organizationId) };
  });

  app.post("/v1/connections/:connectionId/discover", async (req) => {
    const caller = await auth(req, "connections:manage");
    const { connectionId } = z.object({ connectionId: z.uuid() }).parse(req.params);
    const body = z.strictObject({ toolsRequiringApproval: z.array(z.string()).optional() }).parse(req.body ?? {});
    return deps.connectionStore.discoverMcpAndCreateBindings({
      organizationId: caller.organizationId,
      accountId: caller.accountId,
      connectionId,
      toolsRequiringApproval: body.toolsRequiringApproval,
    });
  });

  app.post("/v1/connections/:connectionId/bindings", async (req, reply) => {
    const caller = await auth(req, "connections:manage");
    const { connectionId } = z.object({ connectionId: z.uuid() }).parse(req.params);
    const body = z.strictObject({
      alias: z.string().min(1).max(128),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      path: z.string().min(1),
      description: z.string().optional(),
      inputSchema: z.record(z.string(), z.unknown()).optional(),
      requiresApproval: z.boolean().optional(),
    }).parse(req.body ?? {});
    const created = await deps.connectionStore.createHttpBinding({
      organizationId: caller.organizationId,
      accountId: caller.accountId,
      connectionId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  // Knowledge
  app.post("/v1/knowledge", async (req, reply) => {
    const caller = await auth(req, "knowledge:manage");
    const body = z.strictObject({
      name: z.string().min(1).max(200),
      kind: z.string().min(1).max(64).optional(),
      content: z.string().min(1),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }).parse(req.body ?? {});
    const created = await deps.knowledgeStore.createSource({
      organizationId: caller.organizationId,
      createdBy: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/knowledge", async (req) => {
    const caller = await auth(req, "agents:read");
    return { sources: await deps.knowledgeStore.listSources(caller.organizationId) };
  });

  app.post("/v1/knowledge/search", async (req) => {
    const caller = await auth(req, "agents:read");
    const body = z.strictObject({
      query: z.string().min(1),
      sourceRevisionIds: z.array(z.uuid()).optional(),
      limit: z.number().int().min(1).max(25).optional(),
    }).parse(req.body ?? {});
    return { matches: await deps.knowledgeStore.search({ organizationId: caller.organizationId, ...body }) };
  });

  // Memory
  app.get("/v1/agents/:agentId/memory", async (req) => {
    const caller = await auth(req, "agents:read");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    return { memories: await deps.memoryStore.list({ organizationId: caller.organizationId, agentId }) };
  });

  app.post("/v1/agents/:agentId/memory", async (req, reply) => {
    const caller = await auth(req, "memory:manage");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    const body = z.strictObject({
      kind: z.enum(["semantic", "episodic"]).default("semantic"),
      content: z.string().min(1).max(8192),
      ttlSeconds: z.number().int().positive().optional(),
    }).parse(req.body ?? {});
    const created = await deps.memoryStore.propose({
      organizationId: caller.organizationId,
      agentId,
      accountId: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.delete("/v1/agents/:agentId/memory/:memoryId", async (req) => {
    const caller = await auth(req, "memory:manage");
    const { agentId, memoryId } = z.object({ agentId: z.uuid(), memoryId: z.uuid() }).parse(req.params);
    return deps.memoryStore.forget({ organizationId: caller.organizationId, agentId, memoryId });
  });

  // Agents & Immutable Versions
  app.post("/v1/agents", async (req, reply) => {
    const caller = await auth(req, "agents:manage");
    const body = z.strictObject({
      name: z.string().min(1).max(120),
      purpose: z.string().max(2000).optional(),
      configuration: agentConfigurationSchema,
      autoPublish: z.boolean().default(true),
    }).parse(req.body ?? {});
    const created = await deps.agentStore.createAgent({
      organizationId: caller.organizationId,
      createdBy: caller.accountId,
      ...body,
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/agents", async (req) => {
    const caller = await auth(req, "agents:read");
    return { agents: await deps.agentStore.listAgents(caller.organizationId) };
  });

  app.get("/v1/agents/:agentId", async (req) => {
    const caller = await auth(req, "agents:read");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    return deps.agentStore.getAgent(caller.organizationId, agentId);
  });

  app.patch("/v1/agents/:agentId", async (req) => {
    const caller = await auth(req, "agents:manage");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    const body = z.strictObject({
      name: z.string().min(1).max(120).optional(),
      purpose: z.string().max(2000).optional(),
      configuration: agentConfigurationSchema,
    }).parse(req.body ?? {});
    return deps.agentStore.updateAgentDraft({ organizationId: caller.organizationId, agentId, ...body });
  });

  app.post("/v1/agents/:agentId/publish", async (req, reply) => {
    const caller = await auth(req, "agents:publish");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    const body = z.strictObject({ setDefault: z.boolean().optional() }).parse(req.body ?? {});
    const version = await deps.agentStore.publishVersion({
      organizationId: caller.organizationId,
      agentId,
      createdBy: caller.accountId,
      setDefault: body.setDefault,
    });
    return reply.code(201).send(version);
  });

  app.get("/v1/agents/:agentId/versions", async (req) => {
    const caller = await auth(req, "agents:read");
    const { agentId } = z.object({ agentId: z.uuid() }).parse(req.params);
    return { versions: await deps.agentStore.listVersions(caller.organizationId, agentId) };
  });

  // Conversations
  app.post("/v1/conversations", async (req, reply) => {
    const caller = await auth(req, "runs:start");
    const body = z.strictObject({
      agentId: z.uuid(),
      title: z.string().max(200).optional(),
    }).parse(req.body ?? {});
    const created = await deps.conversationStore.createConversation({
      organizationId: caller.organizationId,
      agentId: body.agentId,
      title: body.title,
      principal: { kind: "api_key", keyId: caller.credentialId, accountId: caller.accountId },
    });
    return reply.code(201).send(created);
  });

  app.get("/v1/conversations/:conversationId/messages", async (req) => {
    const caller = await auth(req, "runs:read");
    const { conversationId } = z.object({ conversationId: z.uuid() }).parse(req.params);
    return { messages: await deps.conversationStore.listMessages(caller.organizationId, conversationId) };
  });

  // Runs, SSE Stream, Controls & Reviews
  app.post("/v1/runs", async (req, reply) => {
    const caller = await auth(req, "runs:start");
    const body = z.strictObject({
      agentId: z.uuid(),
      input: z.string().min(1).max(65536),
      versionId: z.uuid().optional(),
      conversationId: z.uuid().optional(),
      grantId: z.uuid().optional(),
      requestKey: z.string().min(1).max(128).optional(),
      delegatedAssertion: z.string().optional(),
      purpose: z.enum(["production", "preview", "delegation", "compaction", "evaluation"]).optional(),
    }).parse(req.body ?? {});
    const started = await deps.runService.startRun({
      caller,
      agentId: body.agentId,
      inputText: body.input,
      versionId: body.versionId,
      conversationId: body.conversationId,
      grantId: body.grantId,
      requestKey: body.requestKey,
      delegatedAssertion: body.delegatedAssertion,
      purpose: body.purpose,
    });
    return reply.code(started.replayed ? 200 : 202).send(started);
  });

  app.get("/v1/runs/:taskId", async (req) => {
    const caller = await auth(req, "runs:read");
    const { taskId } = z.object({ taskId: z.uuid() }).parse(req.params);
    return deps.runService.getSnapshot(caller.organizationId, taskId);
  });

  app.get("/v1/runs/:taskId/events", async (req, reply) => {
    const caller = await auth(req, "runs:read");
    const { taskId } = z.object({ taskId: z.uuid() }).parse(req.params);
    await streamRunEventsSse({
      request: req,
      reply,
      organizationId: caller.organizationId,
      taskId,
      runService: deps.runService,
      eventBus: deps.eventBus,
    });
  });

  app.post("/v1/runs/:taskId/cancel", async (req) => {
    const caller = await auth(req, "runs:control");
    const { taskId } = z.object({ taskId: z.uuid() }).parse(req.params);
    return deps.runService.cancelRun(caller.organizationId, taskId);
  });

  app.get("/v1/runs/:taskId/pending", async (req) => {
    const caller = await auth(req, "runs:read");
    const { taskId } = z.object({ taskId: z.uuid() }).parse(req.params);
    return { reviews: await deps.runService.listPendingReviews(caller.organizationId, taskId) };
  });

  app.post("/v1/reviews/:reviewId/decide", async (req) => {
    const caller = await auth(req, "reviews:decide");
    const { reviewId } = z.object({ reviewId: z.uuid() }).parse(req.params);
    const body = z.strictObject({
      decision: z.enum(["approved", "rejected"]),
      expectedRequestDigest: z.string().length(64).optional(),
      note: z.string().max(1000).optional(),
    }).parse(req.body ?? {});
    return deps.runService.decideReview({
      organizationId: caller.organizationId,
      reviewId,
      reviewerAccountId: caller.accountId,
      decision: body.decision,
      expectedRequestDigest: body.expectedRequestDigest,
      note: body.note,
    });
  });
}
