import type { Pool } from "pg";
import { buildSearchTsQuery, requestDigest, sha256Hex, type InitiatingPrincipal } from "../../contracts/primitives";
import type { AgentConfiguration, TaskRecord } from "../../contracts/execution";
import type { HarnessMessage } from "../../contracts/model-messages";
import type { RedactionScopeProvider } from "../../contracts/plugins";
import { transaction } from "../../infrastructure/database";
import type { MemoryStore } from "../memory/memory-store";

export interface BuiltContext {
  messages: HarnessMessage[];
  snapshotId: string;
  digest: string;
  estimatedTokens: number;
  blockedStrings: string[];
  sourceReferences: Array<{ chunkId: string; sourceId: string; sectionTitle: string | null }>;
}

export function principalMemoryAccountId(principal: InitiatingPrincipal): string | null {
  if (principal.kind === "human") return principal.accountId;
  if (principal.kind === "api_key") return principal.accountId ?? null;
  return null;
}

function estimateTokens(messages: HarnessMessage[]): number {
  let bytes = 0;
  for (const m of messages) {
    bytes += Buffer.byteLength(m.content ?? "", "utf8");
    if (m.role === "assistant" && m.tool_calls) {
      bytes += Buffer.byteLength(JSON.stringify(m.tool_calls), "utf8");
    }
  }
  return Math.max(16, Math.ceil(bytes / 3.5));
}

export class ContextBuilder {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly memoryStore: MemoryStore,
    private readonly redactionScopes: RedactionScopeProvider[] = [],
  ) {}

  async buildStepContext(input: {
    task: TaskRecord;
    configuration: AgentConfiguration;
    step: number;
    workingMessages: HarnessMessage[];
    additionalSystemInstructions?: string[];
  }): Promise<BuiltContext> {
    const accountId = principalMemoryAccountId(input.task.principal);

    const systemParts: string[] = [input.configuration.instructions];
    if (input.additionalSystemInstructions?.length) {
      systemParts.push(...input.additionalSystemInstructions);
    }

    const checkpointRes = await this.pool.query<{ summary: string }>(
      `SELECT summary FROM ${this.schema}.context_continuity_checkpoints
       WHERE organization_id = $1 AND conversation_id = $2
       ORDER BY revision DESC LIMIT 1`,
      [input.task.organization_id, input.task.conversation_id],
    );
    if (checkpointRes.rowCount && checkpointRes.rows[0]!.summary) {
      systemParts.push(`[Conversation Summary]\n${checkpointRes.rows[0]!.summary}`);
    }

    let memoryScopeId: string | null = null;
    let memoryGeneration = 0;
    if (input.configuration.memory.enabled && accountId) {
      const scopeInfo = await this.memoryStore.getScopeGeneration(
        this.pool,
        input.task.organization_id,
        input.task.agent_id,
        accountId,
      );
      memoryScopeId = scopeInfo.scopeId;
      memoryGeneration = scopeInfo.generation;
      const recalled = await this.memoryStore.recall({
        organizationId: input.task.organization_id,
        agentId: input.task.agent_id,
        accountId,
        query: input.task.input,
        limit: 8,
      });
      if (recalled.length) {
        systemParts.push(
          `[Recalled Memories]\n${recalled.map((m) => `- (${m.kind}) ${m.content}`).join("\n")}`,
        );
      }
    }

    const sourceReferences: Array<{ chunkId: string; sourceId: string; sectionTitle: string | null }> = [];
    if (input.configuration.sourceRevisionIds.length > 0) {
      const tsQuery = buildSearchTsQuery(input.task.input);
      const chunkRes = tsQuery
        ? await this.pool.query<{
            id: string;
            source_id: string;
            section_title: string | null;
            content: string;
          }>(
            `SELECT id, source_id, section_title, content
             FROM ${this.schema}.source_chunks
             WHERE organization_id = $1
               AND source_revision_id = ANY($2::uuid[])
               AND to_tsvector('simple', content) @@ to_tsquery('simple', $3)
             ORDER BY ts_rank(to_tsvector('simple', content), to_tsquery('simple', $3)) DESC, ordinal ASC
             LIMIT 5`,
            [input.task.organization_id, input.configuration.sourceRevisionIds, tsQuery],
          )
        : { rowCount: 0, rows: [] };
      if (chunkRes.rowCount) {
        const snippets: string[] = [];
        for (const r of chunkRes.rows) {
          sourceReferences.push({ chunkId: r.id, sourceId: r.source_id, sectionTitle: r.section_title });
          snippets.push(
            `[Source ${r.source_id}${r.section_title ? ` — ${r.section_title}` : ""}]\n${r.content}`,
          );
        }
        systemParts.push(`[Grounded Knowledge]\n${snippets.join("\n\n")}`);
      }
    }

    const blockedStrings: string[] = [];
    for (const provider of this.redactionScopes) {
      const list = await provider.resolveBlockedRecipients(this.pool, {
        organizationId: input.task.organization_id,
        taskId: input.task.id,
      });
      blockedStrings.push(...list);
    }

    const historyCutoff = Number((input.task as unknown as { history_cutoff?: string | number | null }).history_cutoff ?? input.task.turn_sequence);
    const historyRes = await this.pool.query<{
      sequence: string;
      role: string;
      content: string;
      tool_calls: unknown;
      tool_call_id: string | null;
    }>(
      `SELECT sequence::text, role, content, tool_calls, tool_call_id
       FROM ${this.schema}.messages
       WHERE organization_id = $1 AND conversation_id = $2 AND sequence <= $3
       ORDER BY sequence ASC
       LIMIT 64`,
      [input.task.organization_id, input.task.conversation_id, historyCutoff],
    );

    const historyMessages: HarnessMessage[] = [];
    for (const r of historyRes.rows) {
      if (r.role === "system") {
        historyMessages.push({ role: "system", content: r.content });
      } else if (r.role === "assistant") {
        historyMessages.push({
          role: "assistant",
          content: r.content,
          ...(Array.isArray(r.tool_calls) ? { tool_calls: r.tool_calls as Extract<HarnessMessage, { role: "assistant" }>["tool_calls"] } : {}),
        });
      } else if (r.role === "tool" && r.tool_call_id) {
        historyMessages.push({ role: "tool", tool_call_id: r.tool_call_id, content: r.content });
      } else {
        historyMessages.push({ role: "user", content: r.content });
      }
    }

    const lastMsg = historyMessages.length > 0 ? historyMessages[historyMessages.length - 1] : undefined;
    const hasCurrentUserMsg = lastMsg?.role === "user" && lastMsg.content === input.task.input;

    const allTurnMessages: HarnessMessage[] = [
      ...(hasCurrentUserMsg ? historyMessages : [...historyMessages, { role: "user" as const, content: input.task.input }]),
      ...input.workingMessages,
    ];

    const maxBudgetTokens = input.configuration.context.maxInputTokens ?? 32768;
    const systemMessage: HarnessMessage = { role: "system", content: systemParts.join("\n\n") };
    let assembled: HarnessMessage[] = [systemMessage, ...allTurnMessages];

    while (assembled.length > 2 && estimateTokens(assembled) > maxBudgetTokens) {
      if (allTurnMessages.length <= input.workingMessages.length + 1) break;
      allTurnMessages.shift();
      assembled = [systemMessage, ...allTurnMessages];
    }

    const digest = requestDigest({ messages: assembled, sourceReferences });
    const snapshotId = `${input.task.id}:step:${input.step}:${sha256Hex(digest).slice(0, 12)}`;

    await transaction(this.pool, async (db) => {
      await db.query(
        `INSERT INTO ${this.schema}.context_snapshots(
           id, task_id, step, digest, payload, source_references, memory_scope_id, memory_generation, history_cutoff
         ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9)
         ON CONFLICT (task_id, step) DO NOTHING`,
        [
          snapshotId,
          input.task.id,
          input.step,
          digest,
          JSON.stringify({ messageCount: assembled.length }),
          JSON.stringify(sourceReferences),
          memoryScopeId,
          memoryGeneration,
          historyCutoff,
        ],
      );
    });

    return {
      messages: assembled,
      snapshotId,
      digest,
      estimatedTokens: estimateTokens(assembled),
      blockedStrings,
      sourceReferences,
    };
  }
}
