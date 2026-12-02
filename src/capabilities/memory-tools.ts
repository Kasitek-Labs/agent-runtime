import { sha256Hex } from "../contracts/primitives";
import type { RegisteredTool } from "../contracts/plugins";

export interface MemoryToolBackend {
  propose(input: {
    organizationId: string;
    agentId: string;
    accountId: string;
    taskId: string;
    kind: "semantic" | "episodic";
    content: string;
    ttlSeconds?: number;
  }): Promise<{ memoryId: string; status: string }>;
  recall(input: {
    organizationId: string;
    agentId: string;
    accountId: string;
    query: string;
    limit?: number;
  }): Promise<Array<{ id: string; kind: string; content: string; createdAt: string }>>;
  forget(input: {
    organizationId: string;
    agentId: string;
    accountId: string;
    memoryId: string;
  }): Promise<{ forgotten: boolean }>;
}

export function createMemoryTools(
  backend: MemoryToolBackend,
  identity: { organizationId: string; agentId: string; accountId: string; ttlSeconds?: number },
): Array<RegisteredTool & { bindingDigest: string }> {
  const propose: RegisteredTool & { bindingDigest: string } = {
    bindingDigest: sha256Hex("builtin:memory.propose:v1"),
    definition: {
      name: "memory.propose",
      description: "Store a concise factual (semantic) or session (episodic) memory for future turns.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["semantic", "episodic"], default: "semantic" },
          content: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["content"],
      },
    },
    async execute(args, ctx) {
      const kind = args.kind === "episodic" ? "episodic" : "semantic";
      const content = String(args.content ?? "").trim();
      if (!content) return { ok: false, output: { error: "EMPTY_MEMORY_CONTENT" }, errorCode: "EMPTY_MEMORY_CONTENT" };
      const res = await backend.propose({
        organizationId: identity.organizationId,
        agentId: identity.agentId,
        accountId: identity.accountId,
        taskId: ctx.taskId,
        kind,
        content,
        ttlSeconds: identity.ttlSeconds,
      });
      return { ok: true, output: res };
    },
  };

  const recall: RegisteredTool & { bindingDigest: string } = {
    bindingDigest: sha256Hex("builtin:memory.recall:v1"),
    definition: {
      name: "memory.recall",
      description: "Recall relevant memories stored for this agent and principal.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
        required: ["query"],
      },
    },
    async execute(args) {
      const items = await backend.recall({
        organizationId: identity.organizationId,
        agentId: identity.agentId,
        accountId: identity.accountId,
        query: String(args.query ?? ""),
        limit: args.limit !== undefined ? Number(args.limit) : 8,
      });
      return { ok: true, output: { memories: items } };
    },
  };

  const forget: RegisteredTool & { bindingDigest: string } = {
    bindingDigest: sha256Hex("builtin:memory.forget:v1"),
    definition: {
      name: "memory.forget",
      description: "Forget a previously stored memory by ID.",
      parameters: {
        type: "object",
        properties: { memoryId: { type: "string" } },
        required: ["memoryId"],
      },
    },
    async execute(args) {
      const res = await backend.forget({
        organizationId: identity.organizationId,
        agentId: identity.agentId,
        accountId: identity.accountId,
        memoryId: String(args.memoryId ?? ""),
      });
      return { ok: res.forgotten, output: res };
    },
  };

  return [propose, recall, forget];
}
