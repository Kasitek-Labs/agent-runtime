import type {
  JsonObject,
  JsonValue,
  KnowledgePort,
  MemoryPort,
  MemoryScope,
  RedactionConfig,
  RunIdentity,
  ToolDefinition,
} from "../contracts/index.js";
import { createSecretRedactor } from "../policy/index.js";

export interface KnowledgeSearchToolOptions {
  name?: string;
  description?: string;
  requiredGrants?: readonly string[];
  requiresApproval?: boolean | ((args: JsonObject, identity: RunIdentity) => boolean);
  limit?: number;
  filter?: JsonObject;
}

export function createKnowledgeSearchTool(
  knowledge: KnowledgePort,
  options: KnowledgeSearchToolOptions = {},
): ToolDefinition {
  return {
    name: options.name ?? "search_knowledge",
    description:
      options.description ??
      "Search the knowledge base. Use this when the answer depends on documents, policies, or reference material. Cite the returned source IDs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        limit: {
          type: "integer",
          description: "Maximum number of passages to return.",
          minimum: 1,
          maximum: 20,
        },
        filter: {
          type: "object",
          description: "Optional metadata filter.",
          additionalProperties: true,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    ...(options.requiredGrants ? { requiredGrants: options.requiredGrants } : {}),
    ...(options.requiresApproval !== undefined ? { requiresApproval: options.requiresApproval } : {}),
    async execute(args, ctx) {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query.trim()) return { outcome: "no_evidence", snippets: [] };
      const limit =
        typeof args.limit === "number"
          ? Math.max(1, Math.min(20, Math.floor(args.limit)))
          : (options.limit ?? 5);
      const filter =
        typeof args.filter === "object" && args.filter !== null && !Array.isArray(args.filter)
          ? (args.filter as JsonObject)
          : options.filter;
      const snippets = await knowledge.retrieve({
        runId: ctx.runId,
        ...(ctx.threadId !== undefined ? { threadId: ctx.threadId } : {}),
        identity: ctx.identity,
        queryText: query,
        limit,
        ...(filter ? { filter } : {}),
      });
      return {
        outcome: snippets.length > 0 ? "ok" : "no_evidence",
        snippets: snippets.map((snippet) => ({
          id: snippet.id,
          source: snippet.source,
          ...(snippet.title !== undefined ? { title: snippet.title } : {}),
          ...(snippet.uri !== undefined ? { uri: snippet.uri } : {}),
          content: snippet.content,
          ...(snippet.score !== undefined ? { score: snippet.score } : {}),
          ...(snippet.metadata !== undefined ? { metadata: snippet.metadata } : {}),
        })),
      };
    },
  };
}

export interface RememberToolOptions {
  name?: string;
  description?: string;
  requiredGrants?: readonly string[];
  defaultScope?: MemoryScope;
  redaction?: RedactionConfig;
}

export function createRememberTool(
  memory: MemoryPort,
  options: RememberToolOptions = {},
): ToolDefinition {
  return {
    name: options.name ?? "remember",
    description:
      options.description ??
      "Store an explicit long-term memory for this user or thread. Use only for facts that should survive the current run.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The fact to remember." },
        key: { type: "string", description: "Optional short label." },
        scope: {
          type: "string",
          enum: ["run", "thread", "principal"],
          description: "Memory scope.",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
    ...(options.requiredGrants ? { requiredGrants: options.requiredGrants } : {}),
    async execute(args, ctx): Promise<JsonValue> {
      const rawContent = typeof args.content === "string" ? args.content.trim() : "";
      const redactor = options.redaction ? createSecretRedactor(options.redaction) : undefined;
      const content = redactor ? redactor.redactString(rawContent) : rawContent;
      if (!content) return { stored: false, error: "content is required" };
      const scope =
        args.scope === "run" || args.scope === "thread" || args.scope === "principal"
          ? args.scope
          : (options.defaultScope ?? "principal");
      const entry = await memory.write({
        runId: ctx.runId,
        ...(ctx.threadId !== undefined && scope !== "principal"
          ? { threadId: ctx.threadId }
          : {}),
        ...(ctx.identity.tenantId !== undefined ? { tenantId: ctx.identity.tenantId } : {}),
        principalId: ctx.identity.principalId,
        scope,
        ...(typeof args.key === "string" ? { key: args.key } : {}),
        content,
      });
      ctx.onEvent?.({
        type: "memory.written",
        runId: ctx.runId,
        turn: ctx.turn,
        id: entry.id,
        scope,
        ...(entry.key !== undefined ? { key: entry.key } : {}),
      });
      return { stored: true, id: entry.id, scope };
    },
  };
}
