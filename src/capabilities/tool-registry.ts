import { buildSearchTsQuery, sha256Hex } from "../contracts/primitives";
import type { RegisteredTool } from "../contracts/plugins";
import type { AgentConfiguration } from "../contracts/execution";
import type { SandboxDriver } from "../contracts/executor";
import type { ConnectionVault } from "../infrastructure/vault";
import { discoverMcpTools, invokeMcpTool } from "../adapters/providers/mcp-client";
import { invokeHttpToolOperation } from "../adapters/providers/openapi-adapter";
import type { Pool } from "pg";

export interface BuiltinCapabilityDeps {
  pool: Pool;
  schema: string;
  vault: ConnectionVault;
  sandboxDriver: SandboxDriver;
  capabilityProviders?: Array<{
    id: string;
    toolsForAgent(input: { organizationId: string; agentId: string; configuration: AgentConfiguration }): Promise<RegisteredTool[]>;
  }>;
}

export async function resolveToolsForAgent(
  deps: BuiltinCapabilityDeps,
  input: {
    organizationId: string;
    agentId: string;
    configuration: AgentConfiguration;
  },
): Promise<{
  tools: Map<string, RegisteredTool & { bindingId?: string; bindingDigest: string }>;
  requiresApprovalNames: Set<string>;
}> {
  const result = new Map<string, RegisteredTool & { bindingId?: string; bindingDigest: string }>();
  const requiresApprovalNames = new Set<string>(input.configuration.toolsRequiringApproval ?? []);

  // 1. Built-in sandbox tools when sandbox capability is enabled
  if (input.configuration.capabilities.sandbox.enabled && deps.sandboxDriver.enabled) {
    const execTool: RegisteredTool = {
      definition: {
        name: "sandbox.exec",
        description: "Run a shell command inside an isolated temporary sandbox workspace.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "array", items: { type: "string" }, description: "Argv command tokens" },
            timeoutMs: { type: "integer", minimum: 100, maximum: 60000 },
          },
          required: ["command"],
        },
      },
      requiresApproval: requiresApprovalNames.has("sandbox.exec"),
      async execute(args, ctx) {
        const handle = await deps.sandboxDriver.prepare({
          allocationId: `${ctx.taskId}-${ctx.operationId}`,
          organizationId: ctx.organizationId,
          taskId: ctx.taskId,
        });
        try {
          const cmd = Array.isArray(args.command) ? args.command.map(String) : [];
          const res = await deps.sandboxDriver.exec({
            allocationId: handle.allocationId,
            workdir: handle.workdir,
            command: cmd,
            timeoutMs: Number(args.timeoutMs ?? 15000),
            maxOutputBytes: 65536,
          });
          return { ok: res.exitCode === 0, output: res };
        } finally {
          await deps.sandboxDriver.cleanup(handle);
        }
      },
    };
    result.set("sandbox.exec", { ...execTool, bindingDigest: sha256Hex("builtin:sandbox.exec:v1") });
  }

  // 2. Built-in knowledge search tool when sourceRevisionIds are attached
  if (input.configuration.sourceRevisionIds.length > 0) {
    const searchTool: RegisteredTool = {
      definition: {
        name: "knowledge.search",
        description: "Search grounded knowledge chunks bound to this agent.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search query text" },
            limit: { type: "integer", minimum: 1, maximum: 20 },
          },
          required: ["query"],
        },
      },
      async execute(args, ctx) {
        const tsQuery = buildSearchTsQuery(String(args.query ?? ""));
        if (!tsQuery) return { ok: true, output: { matches: [] } };
        const limit = Math.min(20, Math.max(1, Number(args.limit ?? 5)));
        const rows = await deps.pool.query(
          `SELECT id, source_id, section_title, content,
                  ts_rank(to_tsvector('simple', content), to_tsquery('simple', $2)) AS rank
           FROM ${deps.schema}.source_chunks
           WHERE organization_id = $1
             AND source_revision_id = ANY($3::uuid[])
             AND to_tsvector('simple', content) @@ to_tsquery('simple', $2)
           ORDER BY rank DESC, ordinal ASC
           LIMIT $4`,
          [ctx.organizationId, tsQuery, input.configuration.sourceRevisionIds, limit],
        );
        return { ok: true, output: { matches: rows.rows } };
      },
    };
    result.set("knowledge.search", { ...searchTool, bindingDigest: sha256Hex("builtin:knowledge.search:v1") });
  }

  // 3. Connected tool bindings (MCP & OpenAPI/HTTP)
  if (input.configuration.connectedToolBindingIds.length > 0) {
    const bindings = await deps.pool.query<{
      id: string;
      alias: string;
      digest: string;
      binding: Record<string, unknown>;
      connection_id: string;
      kind: string;
      endpoint: string | null;
      credential_revision: number;
      envelope: Record<string, unknown> | null;
    }>(
      `SELECT cb.id, cb.alias, cb.digest, cb.binding, cb.connection_id,
              c.kind, c.endpoint, c.credential_revision,
              cc.envelope
       FROM ${deps.schema}.capability_bindings cb
       JOIN ${deps.schema}.connections c
         ON c.organization_id = cb.organization_id AND c.id = cb.connection_id
       LEFT JOIN ${deps.schema}.connection_credentials cc
         ON cc.connection_id = c.id AND cc.revision = c.credential_revision AND cc.state = 'active'
       WHERE cb.organization_id = $1
         AND cb.id = ANY($2::uuid[])
         AND c.state = 'active'`,
      [input.organizationId, input.configuration.connectedToolBindingIds],
    );

    for (const row of bindings.rows) {
      let authHeader: string | undefined;
      if (row.envelope) {
        authHeader = deps.vault.open(
          input.organizationId,
          row.connection_id,
          row.credential_revision,
          row.envelope as unknown as { keyId: string; iv: string; tag: string; ciphertext: string },
        );
      }
      const b = row.binding;
      const toolName = String(b.toolName ?? row.alias);
      const needsApproval = Boolean(b.requiresApproval) || requiresApprovalNames.has(toolName);
      if (needsApproval) requiresApprovalNames.add(toolName);

      if (row.kind === "mcp" && row.endpoint) {
        result.set(toolName, {
          bindingId: row.id,
          bindingDigest: row.digest,
          requiresApproval: needsApproval,
          definition: {
            name: toolName,
            description: String(b.description ?? `MCP tool ${toolName}`),
            parameters: (b.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
            requiresApproval: needsApproval,
          },
          execute: async (args) => {
            const res = await invokeMcpTool(
              { endpoint: row.endpoint!, ...(authHeader ? { authorization: authHeader } : {}) },
              String(b.remoteToolName ?? toolName),
              args,
            );
            return { ok: !res.isError, output: res.structuredContent ?? res.content };
          },
        });
      } else if ((row.kind === "openapi" || row.kind === "http") && row.endpoint) {
        result.set(toolName, {
          bindingId: row.id,
          bindingDigest: row.digest,
          requiresApproval: needsApproval,
          definition: {
            name: toolName,
            description: String(b.description ?? `HTTP tool ${toolName}`),
            parameters: (b.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
            requiresApproval: needsApproval,
          },
          execute: async (args) => {
            const res = await invokeHttpToolOperation(
              {
                method: (String(b.method ?? "POST").toUpperCase() as "GET" | "POST" | "PUT" | "PATCH" | "DELETE"),
                baseUrl: row.endpoint!,
                path: String(b.path ?? "/"),
                ...(authHeader ? { authorization: authHeader } : {}),
              },
              args,
            );
            return { ok: res.ok, output: res.body };
          },
        });
      }
    }
  }

  // 4. Plugin CapabilityProviders
  for (const provider of deps.capabilityProviders ?? []) {
    const provided = await provider.toolsForAgent(input);
    for (const tool of provided) {
      const needsApproval = Boolean(tool.requiresApproval) || requiresApprovalNames.has(tool.definition.name);
      if (needsApproval) requiresApprovalNames.add(tool.definition.name);
      result.set(tool.definition.name, {
        ...tool,
        requiresApproval: needsApproval,
        bindingDigest: sha256Hex(`plugin:${provider.id}:${tool.definition.name}`),
      });
    }
  }

  return { tools: result, requiresApprovalNames };
}

export { discoverMcpTools };
