import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { PlatformError, requestDigest, sha256Hex } from "../../contracts/primitives";
import { agentConfigurationSchema, type TaskRecord } from "../../contracts/execution";
import type { RegisteredTool } from "../../contracts/plugins";
import { transaction } from "../../infrastructure/database";

export interface DelegateSpawnResult {
  childTaskId: string;
  conversationId: string;
  reservedTokens: number;
}

export class DelegationStore {
  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
  ) {}

  async spawnDelegatedTask(input: {
    parentTask: TaskRecord;
    operationId: string;
    slot: number;
    targetAgentId?: string;
    childInput: string;
    tokenBudget?: number;
  }): Promise<DelegateSpawnResult> {
    if (input.parentTask.depth >= 4) {
      throw new PlatformError("DELEGATION_DEPTH_EXCEEDED", 400, "Maximum delegation depth (4) reached");
    }
    const cleanInput = input.childInput.trim();
    if (!cleanInput) {
      throw new PlatformError("EMPTY_DELEGATION_INPUT", 400, "Delegated task input cannot be empty");
    }
    const targetAgentId = input.targetAgentId ?? input.parentTask.agent_id;
    const reqDigest = requestDigest({ targetAgentId, childInput: cleanInput, operationId: input.operationId, slot: input.slot });

    return transaction(this.pool, async (db) => {
      // Idempotency check in immutable delegations ledger
      const existing = await db.query<{ child_task_id: string }>(
        `SELECT child_task_id FROM ${this.schema}.delegations
         WHERE parent_task_id = $1 AND operation_id = $2 AND slot = $3`,
        [input.parentTask.id, input.operationId, input.slot],
      );
      if (existing.rowCount) {
        const childId = existing.rows[0]!.child_task_id;
        const t = await db.query<{ conversation_id: string }>(
          `SELECT conversation_id FROM ${this.schema}.tasks WHERE id = $1`,
          [childId],
        );
        return {
          childTaskId: childId,
          conversationId: t.rows[0]!.conversation_id,
          reservedTokens: 0,
        };
      }

      // Lock ONLY execution_roots (never organizations!)
      const rootRes = await db.query<{
        tokens_used: number;
        tokens_reserved: number;
        child_reserved_tokens: number;
        root_token_limit: number;
      }>(
        `SELECT er.tokens_used, er.tokens_reserved, er.child_reserved_tokens, rt.root_token_limit
         FROM ${this.schema}.execution_roots er
         JOIN ${this.schema}.tasks rt ON rt.id = er.root_task_id
         WHERE er.root_task_id = $1 FOR UPDATE OF er`,
        [input.parentTask.root_task_id],
      );
      if (!rootRes.rowCount) {
        throw new PlatformError("EXECUTION_ROOT_MISSING", 409, "Parent execution root not found");
      }
      const root = rootRes.rows[0]!;
      const available = root.root_token_limit - root.tokens_used - root.tokens_reserved - root.child_reserved_tokens;
      const desired = Math.max(4096, Math.min(available, input.tokenBudget ?? Math.floor(available / 2)));
      if (available < 2048) {
        throw new PlatformError("ROOT_BUDGET_EXHAUSTED", 429, "Insufficient remaining token budget for child delegation");
      }

      // Resolve target agent default published version (or reuse parent's if same agent)
      let versionId = input.parentTask.version_id;
      let effectiveConfig = input.parentTask.effective_configuration;
      if (targetAgentId !== input.parentTask.agent_id) {
        const agentRes = await db.query<{ default_version_id: string | null }>(
          `SELECT default_version_id FROM ${this.schema}.agents WHERE organization_id = $1 AND id = $2`,
          [input.parentTask.organization_id, targetAgentId],
        );
        if (!agentRes.rowCount || !agentRes.rows[0]!.default_version_id) {
          throw new PlatformError("DELEGATE_AGENT_NOT_PUBLISHED", 404, "Target delegate agent is missing or has no published version");
        }
        versionId = agentRes.rows[0]!.default_version_id;
        const verRes = await db.query<{ configuration: unknown }>(
          `SELECT configuration FROM ${this.schema}.agent_versions WHERE id = $1`,
          [versionId],
        );
        effectiveConfig = agentConfigurationSchema.parse(verRes.rows[0]!.configuration);
      }

      const conversationId = randomUUID();
      const childTaskId = randomUUID();

      await db.query(
        `INSERT INTO ${this.schema}.conversations(id, title, organization_id, agent_id, principal)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [conversationId, `Delegation from ${input.parentTask.id}`, input.parentTask.organization_id, targetAgentId, JSON.stringify(input.parentTask.principal)],
      );

      await db.query(
        `INSERT INTO ${this.schema}.tasks(
           id, organization_id, agent_id, resource_id, caller_client_id, principal,
           version_id, grant_id, conversation_id, request_key, request_digest, input,
           state, execution_purpose, turn_sequence, root_task_id, parent_task_id, depth,
           delegation_operation_id, effective_configuration, root_token_limit
         ) VALUES (
           $1,$2,$3,$4,$5,$6::jsonb,
           $7,$8,$9,$10,$11,$12,
           'accepted','delegation',1,$13,$14,$15,
           $16,$17::jsonb,$18
         )`,
        [
          childTaskId,
          input.parentTask.organization_id,
          targetAgentId,
          input.parentTask.resource_id,
          input.parentTask.caller_client_id,
          JSON.stringify(input.parentTask.principal),
          versionId,
          input.parentTask.grant_id,
          conversationId,
          `delegation:${input.parentTask.id}:${input.operationId}:${input.slot}`,
          reqDigest,
          cleanInput,
          input.parentTask.root_task_id,
          input.parentTask.id,
          input.parentTask.depth + 1,
          input.operationId,
          JSON.stringify(effectiveConfig),
          desired,
        ],
      );

      await db.query(
        `INSERT INTO ${this.schema}.messages(id, conversation_id, organization_id, sequence, role, content, task_id)
         VALUES ($1, $2, $3, 1, 'user', $4, $5)`,
        [randomUUID(), conversationId, input.parentTask.organization_id, cleanInput, childTaskId],
      );

      await db.query(
        `INSERT INTO ${this.schema}.delegations(
           parent_task_id, operation_id, slot, child_task_id, binding_id, input_manifest, request_digest
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
        [
          input.parentTask.id,
          input.operationId,
          input.slot,
          childTaskId,
          targetAgentId,
          JSON.stringify({ input: cleanInput, tokenBudget: desired }),
          reqDigest,
        ],
      );

      await db.query(
        `UPDATE ${this.schema}.execution_roots
         SET child_reserved_tokens = child_reserved_tokens + $2
         WHERE root_task_id = $1`,
        [input.parentTask.root_task_id, desired],
      );

      await db.query(
        `INSERT INTO ${this.schema}.task_outbox(task_id) VALUES ($1) ON CONFLICT (task_id) DO NOTHING`,
        [childTaskId],
      );

      return { childTaskId, conversationId, reservedTokens: desired };
    });
  }

  async waitForChildCompletion(childTaskId: string, timeoutMs = 90_000): Promise<{
    state: string;
    output: string | null;
    errorCode: string | null;
  }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await this.pool.query<{ state: string; output: string | null; error_code: string | null }>(
        `SELECT state, output, error_code FROM ${this.schema}.tasks WHERE id = $1`,
        [childTaskId],
      );
      if (!res.rowCount) {
        return { state: "failed", output: null, errorCode: "CHILD_TASK_MISSING" };
      }
      const row = res.rows[0]!;
      if (["completed", "incomplete", "refused", "failed", "cancelled", "uncertain"].includes(row.state)) {
        return { state: row.state, output: row.output, errorCode: row.error_code };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return { state: "uncertain", output: null, errorCode: "DELEGATION_WAIT_TIMEOUT" };
  }

  createDelegationTool(parentTask: TaskRecord): RegisteredTool & { bindingDigest: string } {
    return {
      bindingDigest: sha256Hex("builtin:agents.delegate:v1"),
      definition: {
        name: "agents.delegate",
        description: "Delegate a focused sub-task to another published agent (or yourself) and wait for its result.",
        parameters: {
          type: "object",
          properties: {
            agentId: { type: "string", description: "Target published agent UUID (defaults to current agent)" },
            task: { type: "string", minLength: 1, description: "Clear self-contained prompt for the delegate agent" },
            tokenBudget: { type: "integer", minimum: 2048 },
          },
          required: ["task"],
        },
      },
      execute: async (args, ctx) => {
        const spawned = await this.spawnDelegatedTask({
          parentTask,
          operationId: ctx.operationId,
          slot: 0,
          targetAgentId: typeof args.agentId === "string" ? args.agentId : undefined,
          childInput: String(args.task ?? ""),
          tokenBudget: args.tokenBudget !== undefined ? Number(args.tokenBudget) : undefined,
        });
        const settled = await this.waitForChildCompletion(spawned.childTaskId);
        return {
          ok: settled.state === "completed",
          output: {
            childTaskId: spawned.childTaskId,
            state: settled.state,
            output: settled.output,
            errorCode: settled.errorCode,
          },
          ...(settled.errorCode ? { errorCode: settled.errorCode } : {}),
        };
      },
    };
  }
}
