import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PlatformError, requestDigest, type InitiatingPrincipal, type TaskState } from "../../contracts/primitives";
import type { AuthenticatedCaller, ApplicationRunSnapshot, ApplicationRunStartResponse } from "../../contracts/applications";
import { assertGrantAuthority, type AgentConfiguration } from "../../contracts/execution";
import { transaction } from "../../infrastructure/database";
import type { RestateClient } from "../../infrastructure/restate-client";
import type { RuntimeMetrics } from "../../observability/metrics";
import { ToolReviewStore } from "../../capabilities/tool-reviews";
import { AccessStore } from "../access/access-store";
import { AgentStore } from "../agents/agent-store";

export class RunService {
  private readonly reviewStore: ToolReviewStore;

  constructor(
    private readonly pool: Pool,
    private readonly schema: string,
    private readonly agentStore: AgentStore,
    private readonly accessStore: AccessStore,
    private readonly metrics: RuntimeMetrics,
    restate?: RestateClient,
  ) {
    this.reviewStore = new ToolReviewStore(pool, schema, restate);
  }

  async startRun(input: {
    caller: AuthenticatedCaller;
    agentId: string;
    versionId?: string;
    conversationId?: string;
    grantId?: string;
    requestKey?: string;
    delegatedAssertion?: string;
    inputText: string;
    purpose?: "production" | "preview" | "delegation" | "compaction" | "evaluation";
  }): Promise<ApplicationRunStartResponse> {
    if (
      input.caller.allowedAgentIds?.length &&
      !input.caller.allowedAgentIds.includes(input.agentId)
    ) {
      throw new PlatformError("APPLICATION_AGENT_DENIED", 403, "Application credential is not permitted to run this agent");
    }

    const cleanInput = input.inputText.trim();
    if (!cleanInput || Buffer.byteLength(cleanInput, "utf8") > 65536) {
      throw new PlatformError("INVALID_INPUT", 400, "Run input must be between 1 and 65536 bytes");
    }

    const agent = await this.agentStore.getAgent(input.caller.organizationId, input.agentId);
    const versionId = input.versionId ?? agent.defaultVersionId;
    if (!versionId) {
      throw new PlatformError("AGENT_NOT_PUBLISHED", 409, "Agent has no published version yet; publish or set autoPublish");
    }
    const version = await this.agentStore.getVersion(input.caller.organizationId, input.agentId, versionId);

    // Resolve initiating principal
    let principal: InitiatingPrincipal;
    let verifiedAssertion: { subject: string; assertionDigest: string; issuedAt: string; expiresAt: string } | null = null;
    if (input.caller.credentialKind === "application" && input.caller.applicationId) {
      if (input.delegatedAssertion) {
        const verified = await this.accessStore.verifyApplicationAssertion({
          organizationId: input.caller.organizationId,
          applicationId: input.caller.applicationId,
          assertion: input.delegatedAssertion,
        });
        verifiedAssertion = verified;
        principal = {
          kind: "application",
          applicationId: input.caller.applicationId,
          subject: verified.subject,
        };
      } else {
        principal = {
          kind: "application",
          applicationId: input.caller.applicationId,
          subject: "service",
        };
      }
    } else {
      principal = {
        kind: "api_key",
        keyId: input.caller.credentialId,
        ...(input.caller.accountId ? { accountId: input.caller.accountId } : {}),
      };
    }

    const callerClientId = `${input.caller.credentialKind}:${input.caller.credentialId}`;
    const resourceId = `agent:${input.agentId}`;
    const requestKey = input.requestKey?.trim() || randomUUID();
    const reqDigest = requestDigest({
      agentId: input.agentId,
      versionId,
      conversationId: input.conversationId ?? null,
      input: cleanInput,
    });

    // Validate explicit ExecutionGrant OR issue one dynamically for authenticated caller
    let effectiveGrantId = input.grantId;
    let effectiveRootTokenLimit = 128000;
    if (effectiveGrantId) {
      const grant = await this.accessStore.getExecutionGrant(input.caller.organizationId, effectiveGrantId);
      if (!grant) throw new PlatformError("GRANT_NOT_FOUND", 404, "Execution grant not found");
      assertGrantAuthority(
        grant,
        { organizationId: input.caller.organizationId, resourceId, callerClientId, principal },
        versionId,
        version.configuration,
      );
      effectiveRootTokenLimit = grant.rootTokenLimit ?? 128000;
    } else {
      const grant = await this.accessStore.issueExecutionGrant({
        organizationId: input.caller.organizationId,
        resourceId,
        callerClientId,
        principal,
        applicationCredentialId: input.caller.credentialKind === "application" ? input.caller.credentialId : null,
        versionId,
        configuration: version.configuration,
      });
      effectiveGrantId = grant.id;
      effectiveRootTokenLimit = grant.rootTokenLimit ?? 128000;
    }

    const result = await transaction(this.pool, async (db) => {
      // Idempotency replay check
      const existing = await db.query<{ id: string; conversation_id: string; state: TaskState; request_digest: string }>(
        `SELECT id, conversation_id, state, request_digest
         FROM ${this.schema}.tasks
         WHERE organization_id = $1 AND caller_client_id = $2 AND resource_id = $3 AND request_key = $4`,
        [input.caller.organizationId, callerClientId, resourceId, requestKey],
      );
      if (existing.rowCount) {
        const row = existing.rows[0]!;
        if (row.request_digest !== reqDigest) {
          throw new PlatformError("IDEMPOTENCY_CONFLICT", 409, "requestKey was reused with a different request payload");
        }
        return { taskId: row.id, conversationId: row.conversation_id, state: row.state, replayed: true };
      }

      // Resolve or create conversation
      let conversationId = input.conversationId;
      let turnSequence = 1;
      if (conversationId) {
        const conv = await db.query<{ next_sequence: string }>(
          `UPDATE ${this.schema}.conversations
           SET next_sequence = next_sequence + 1
           WHERE organization_id = $1 AND id = $2 AND deleted_at IS NULL
           RETURNING next_sequence::text`,
          [input.caller.organizationId, conversationId],
        );
        if (!conv.rowCount) {
          throw new PlatformError("CONVERSATION_NOT_FOUND", 404, "Conversation not found");
        }
        turnSequence = Number(conv.rows[0]!.next_sequence);
      } else {
        conversationId = randomUUID();
        await db.query(
          `INSERT INTO ${this.schema}.conversations(id, next_sequence, title, organization_id, agent_id, principal)
           VALUES ($1, 1, $2, $3, $4, $5::jsonb)`,
          [conversationId, cleanInput.slice(0, 80), input.caller.organizationId, input.agentId, JSON.stringify(principal)],
        );
      }

      const taskId = randomUUID();
      await db.query(
        `INSERT INTO ${this.schema}.tasks(
           id, organization_id, agent_id, resource_id, caller_client_id, principal,
           version_id, grant_id, conversation_id, request_key, request_digest, input,
           state, execution_purpose, turn_sequence, root_task_id, effective_configuration, root_token_limit
         ) VALUES (
           $1,$2,$3,$4,$5,$6::jsonb,
           $7,$8,$9,$10,$11,$12,
           'accepted',$13,$14,$1,$15::jsonb,$16
         )`,
        [
          taskId,
          input.caller.organizationId,
          input.agentId,
          resourceId,
          callerClientId,
          JSON.stringify(principal),
          versionId,
          effectiveGrantId,
          conversationId,
          requestKey,
          reqDigest,
          cleanInput,
          input.purpose ?? "production",
          turnSequence,
          JSON.stringify(version.configuration),
          effectiveRootTokenLimit,
        ],
      );

      await db.query(
        `INSERT INTO ${this.schema}.messages(id, conversation_id, organization_id, sequence, role, content, task_id)
         VALUES ($1,$2,$3,$4,'user',$5,$6)`,
        [randomUUID(), conversationId, input.caller.organizationId, turnSequence, cleanInput, taskId],
      );

      if (verifiedAssertion && input.caller.applicationId) {
        await db.query(
          `INSERT INTO ${this.schema}.application_delegations(
             task_id, organization_id, application_id, credential_id, subject, assertion_digest, issued_at, expires_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            taskId,
            input.caller.organizationId,
            input.caller.applicationId,
            input.caller.credentialId,
            verifiedAssertion.subject,
            verifiedAssertion.assertionDigest,
            verifiedAssertion.issuedAt,
            verifiedAssertion.expiresAt,
          ],
        );
      }

      // Enqueue into task_outbox -> triggers PG NOTIFY 'runtime_task_outbox' immediately
      await db.query(
        `INSERT INTO ${this.schema}.task_outbox(task_id) VALUES ($1)`,
        [taskId],
      );

      return { taskId, conversationId, state: "accepted" as TaskState, replayed: false };
    });

    if (!result.replayed) this.metrics.inc("runsStarted", 1);
    return result;
  }

  async getSnapshot(organizationId: string, taskId: string): Promise<ApplicationRunSnapshot> {
    const res = await this.pool.query(
      `SELECT id, agent_id, version_id, conversation_id, state, output, error_code,
              tokens_used, model_calls, tool_calls, created_at, updated_at
       FROM ${this.schema}.tasks
       WHERE organization_id = $1 AND id = $2`,
      [organizationId, taskId],
    );
    if (!res.rowCount) throw new PlatformError("RUN_NOT_FOUND", 404, "Run not found");
    const r = res.rows[0]!;
    return {
      taskId: String(r.id),
      agentId: String(r.agent_id),
      versionId: String(r.version_id),
      conversationId: String(r.conversation_id),
      state: r.state as TaskState,
      output: r.output ? String(r.output) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      tokensUsed: Number(r.tokens_used),
      modelCalls: Number(r.model_calls),
      toolCalls: Number(r.tool_calls),
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async cancelRun(organizationId: string, taskId: string) {
    return transaction(this.pool, async (db) => {
      const res = await db.query<{ state: TaskState }>(
        `SELECT state FROM ${this.schema}.tasks WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [organizationId, taskId],
      );
      if (!res.rowCount) throw new PlatformError("RUN_NOT_FOUND", 404, "Run not found");
      const curr = res.rows[0]!.state;
      if (["completed", "incomplete", "refused", "failed", "cancelled", "uncertain"].includes(curr)) {
        return { taskId, state: curr };
      }
      const nextState: TaskState = curr === "accepted" ? "cancelled" : "cancel_requested";
      await db.query(
        `UPDATE ${this.schema}.tasks
         SET state = $2,
             error_code = CASE WHEN $2 = 'cancelled' THEN 'CANCELLED_BY_CALLER' ELSE error_code END,
             updated_at = now()
         WHERE id = $1`,
        [taskId, nextState],
      );
      await db.query(
        `INSERT INTO ${this.schema}.task_controls(task_id, generation, kind)
         VALUES ($1, (EXTRACT(EPOCH FROM now()) * 1000)::bigint, 'cancel')
         ON CONFLICT (task_id, generation) DO NOTHING`,
        [taskId],
      );
      return { taskId, state: nextState };
    });
  }

  async listPendingReviews(organizationId: string, taskId: string) {
    return this.reviewStore.listPendingForTask(organizationId, taskId);
  }

  async decideReview(input: {
    organizationId: string;
    reviewId: string;
    reviewerAccountId?: string;
    decision: "approved" | "rejected";
    expectedRequestDigest?: string;
    note?: string;
  }) {
    return this.reviewStore.decideReview(input);
  }
}
