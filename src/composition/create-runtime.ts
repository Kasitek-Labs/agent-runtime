import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { AgentRuntimePlugins } from "../contracts/plugins";
import { loadRuntimeConfig, type RuntimeConfig } from "../infrastructure/config";
import { createDatabasePool, validateSchemaName } from "../infrastructure/database";
import { RuntimeEventBus } from "../infrastructure/event-bus";
import { setupRuntimeSchema } from "../infrastructure/migrate";
import { RestateClient } from "../infrastructure/restate-client";
import { connectionVaultFromEnvironment, type ConnectionVault } from "../infrastructure/vault";
import { createDefaultSandboxDriver } from "../adapters/executors";
import { EventStore } from "../observability/event-store";
import { RuntimeMetrics } from "../observability/metrics";
import { DelegationStore } from "../execution/delegation/delegation-store";
import { OutboxDispatcher } from "../execution/lifecycle/dispatcher";
import { MemoryStore } from "../execution/memory/memory-store";
import { createAgentRunWorkflow } from "../execution/kernel/run-workflow";
import { AccessStore, BuiltinApiKeyAuthProvider } from "../platform/access/access-store";
import { AgentStore } from "../platform/agents/agent-store";
import { CapabilityConnectionStore } from "../platform/capabilities/connection-store";
import { ConversationStore } from "../platform/conversations/conversation-store";
import { KnowledgeStore } from "../platform/knowledge/knowledge-store";
import { ProviderStore } from "../platform/providers/provider-store";
import { RunService } from "../platform/runs/run-service";
import { registerRuntimeHttpRoutes } from "../integrations/http/routes";
import { RuntimeReaper } from "./reapers";

export interface CreateAgentRuntimeOptions {
  config?: RuntimeConfig;
  pool?: Pool;
  role?: "api" | "worker" | "combined";
  ensureSchema?: boolean;
  startEventBus?: boolean;
  startDispatcher?: boolean;
  startReaper?: boolean;
}

export interface AgentRuntimeInstance {
  config: RuntimeConfig;
  schema: string;
  pool: Pool;
  vault: ConnectionVault;
  restate: RestateClient;
  eventBus: RuntimeEventBus;
  eventStore: EventStore;
  metrics: RuntimeMetrics;
  accessStore: AccessStore;
  agentStore: AgentStore;
  providerStore: ProviderStore;
  connectionStore: CapabilityConnectionStore;
  knowledgeStore: KnowledgeStore;
  memoryStore: MemoryStore;
  conversationStore: ConversationStore;
  delegationStore: DelegationStore;
  runService: RunService;
  dispatcher: OutboxDispatcher;
  reaper: RuntimeReaper;
  runWorkflow: ReturnType<typeof createAgentRunWorkflow>;
  buildHttpApp: () => Promise<FastifyInstance>;
  startBackground: () => Promise<void>;
  shutdown: () => Promise<void>;
}

export async function createAgentRuntime(
  plugins: AgentRuntimePlugins = {},
  options: CreateAgentRuntimeOptions = {},
): Promise<AgentRuntimeInstance> {
  const config = options.config ?? loadRuntimeConfig();
  const schema = validateSchemaName(plugins.schemaName ?? config.RUNTIME_DB_SCHEMA);
  const ownsPool = !options.pool;
  const pool = options.pool ?? createDatabasePool(config.DATABASE_URL, options.role ?? "runtime");

  if (options.ensureSchema) {
    await setupRuntimeSchema(pool, {
      schemaName: schema,
      bootstrapApiKey: config.RUNTIME_BOOTSTRAP_API_KEY,
    });
  }

  const vault = connectionVaultFromEnvironment();
  const restate = new RestateClient({
    ingressUrl: config.RESTATE_INGRESS_URL,
    adminUrl: config.RESTATE_ADMIN_URL,
  });
  const metrics = new RuntimeMetrics();
  const eventBus = new RuntimeEventBus(config.DATABASE_URL, pool, schema);
  const eventStore = new EventStore(pool, schema, eventBus, plugins.analytics);

  const auth = plugins.auth ?? new BuiltinApiKeyAuthProvider(pool, schema);
  const accessStore = new AccessStore(pool, schema);
  const agentStore = new AgentStore(pool, schema);
  const providerStore = new ProviderStore(pool, schema, vault);
  const connectionStore = new CapabilityConnectionStore(pool, schema, vault);
  const knowledgeStore = new KnowledgeStore(pool, schema);
  const memoryStore = new MemoryStore(pool, schema);
  const conversationStore = new ConversationStore(pool, schema);
  const delegationStore = new DelegationStore(pool, schema);
  const runService = new RunService(pool, schema, agentStore, accessStore, metrics, restate);

  const sandboxDriver = plugins.sandboxDriver ?? createDefaultSandboxDriver(config);
  const runWorkflow = createAgentRunWorkflow({
    pool,
    schema,
    config,
    vault,
    eventStore,
    metrics,
    memoryStore,
    delegationStore,
    sandboxDriver,
    restate,
    entitlements: plugins.entitlements,
    capabilityProviders: plugins.capabilityProviders,
    redactionScopes: plugins.redactionScopes,
    kernelHooks: plugins.kernelHooks,
  });

  const dispatcher = new OutboxDispatcher(pool, schema, restate, eventBus);
  const reaper = new RuntimeReaper(pool, schema, restate);

  const buildHttpApp = async () => {
    const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
    registerRuntimeHttpRoutes(app, {
      schema,
      auth,
      accessStore,
      agentStore,
      providerStore,
      connectionStore,
      knowledgeStore,
      memoryStore,
      conversationStore,
      runService,
      eventBus,
      metrics,
      checkReady: async () => {
        try {
          await pool.query("SELECT 1");
          return { ok: true, postgres: true, schema };
        } catch {
          return { ok: false, postgres: false, schema };
        }
      },
    });
    for (const register of plugins.routes ?? []) {
      await register(app);
    }
    return app;
  };

  const startBackground = async () => {
    if (options.startEventBus ?? true) {
      await eventBus.start();
    }
    if (options.startDispatcher ?? false) {
      dispatcher.start();
    }
    if (options.startReaper ?? false) {
      reaper.start();
    }
  };

  const shutdown = async () => {
    dispatcher.stop();
    reaper.stop();
    await eventBus.stop();
    if (ownsPool) {
      await pool.end();
    }
  };

  return {
    config,
    schema,
    pool,
    vault,
    restate,
    eventBus,
    eventStore,
    metrics,
    accessStore,
    agentStore,
    providerStore,
    connectionStore,
    knowledgeStore,
    memoryStore,
    conversationStore,
    delegationStore,
    runService,
    dispatcher,
    reaper,
    runWorkflow,
    buildHttpApp,
    startBackground,
    shutdown,
  };
}
