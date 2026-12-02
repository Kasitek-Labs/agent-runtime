import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PlatformError, requestDigest, sha256Hex } from "../../contracts/primitives";
import type { TaskRecord } from "../../contracts/execution";
import type { EntitlementsPort } from "../../contracts/plugins";
import type { HarnessMessage, ToolDefinition } from "../../contracts/model-messages";
import type { ResolvedModelRoute } from "../../contracts/model-providers";
import { StreamingCredentialFilter } from "../../infrastructure/credential-reflection";
import { transaction } from "../../infrastructure/database";
import {
  callProviderModel,
  ProviderTransportError,
  type ModelTransportResponse,
} from "../../adapters/models/provider-transport";
import type { EventStore } from "../../observability/event-store";
import type { RuntimeMetrics } from "../../observability/metrics";

export interface DispatchStreamingModelInput {
  pool: Pool;
  schema: string;
  eventStore: EventStore;
  metrics?: RuntimeMetrics;
  entitlements?: EntitlementsPort;
  allowPrivateEndpoints: boolean;
  task: TaskRecord;
  step: number;
  route: ResolvedModelRoute;
  secret: string;
  messages: HarnessMessage[];
  tools: ToolDefinition[];
  blockedStrings: string[];
  estimatedInputTokens: number;
}

export interface DispatchedModelResult {
  operationId: string;
  response: ModelTransportResponse;
  emittedSafeText: string;
}

/**
 * Invokes the upstream LLM stream with ZERO database locks held during I/O:
 *   1. Short pre-call TX: reserve tokens on execution_roots & record operation started.
 *   2. Stream chunks -> StreamingCredentialFilter -> EventStore live `text.delta`.
 *   3. Short post-call TX: settle tokens & persist completed/failed operation state.
 */
export async function invokeStreamingModel(input: DispatchStreamingModelInput): Promise<DispatchedModelResult> {
  const operationId = `${input.task.id}:model:${input.step}`;
  const reqPayload = {
    route: { providerId: input.route.providerId, modelId: input.route.modelId, protocol: input.route.protocol },
    messagesCount: input.messages.length,
    tools: input.tools.map((t) => t.name),
  };
  const reqDigest = requestDigest(reqPayload);
  const routeDigest = requestDigest(input.route);
  const reserveTokens = Math.max(256, input.estimatedInputTokens + input.route.maxOutputTokens);
  const attemptId = randomUUID();

  // 1. Short pre-call transaction
  const preState = await transaction(input.pool, async (db) => {
    const existing = await db.query<{ state: string; output: ModelTransportResponse | null }>(
      `SELECT state, output FROM ${input.schema}.operations WHERE task_id = $1 AND id = $2`,
      [input.task.id, operationId],
    );
    if (existing.rowCount && existing.rows[0]!.state === "completed" && existing.rows[0]!.output) {
      return { replay: existing.rows[0]!.output };
    }

    const taskRes = await db.query<{ state: string }>(
      `SELECT state FROM ${input.schema}.tasks WHERE id = $1`,
      [input.task.id],
    );
    if (!taskRes.rowCount || taskRes.rows[0]!.state === "cancel_requested" || taskRes.rows[0]!.state === "cancelled") {
      throw new PlatformError("TASK_CANCELLED", 409, "Run cancellation was requested");
    }

    if (input.entitlements) {
      const decision = await input.entitlements.checkRunAdmission(db, {
        organizationId: input.task.organization_id,
        agentId: input.task.agent_id,
        estimatedTokens: reserveTokens,
      });
      if (!decision.allowed) {
        throw new PlatformError(decision.reasonCode ?? "ENTITLEMENT_DENIED", 402, "Run entitlement check failed");
      }
    }

    const rootRes = await db.query<{
      tokens_used: number;
      tokens_reserved: number;
      child_reserved_tokens: number;
      root_token_limit: number;
      model_calls: number;
    }>(
      `SELECT er.tokens_used, er.tokens_reserved, er.child_reserved_tokens, rt.root_token_limit, er.model_calls
       FROM ${input.schema}.execution_roots er
       JOIN ${input.schema}.tasks rt ON rt.id = er.root_task_id
       WHERE er.root_task_id = $1 FOR UPDATE OF er`,
      [input.task.root_task_id],
    );
    let actualReserved = reserveTokens;
    if (rootRes.rowCount) {
      const root = rootRes.rows[0]!;
      if (root.model_calls >= 64) {
        throw new PlatformError("MODEL_CALL_LIMIT_EXCEEDED", 429, "Maximum model call budget exceeded for run tree");
      }
      const available = Math.max(0, root.root_token_limit - root.tokens_used - root.tokens_reserved - root.child_reserved_tokens);
      actualReserved = Math.min(reserveTokens, available);
      await db.query(
        `UPDATE ${input.schema}.execution_roots
         SET tokens_reserved = tokens_reserved + $2, model_calls = model_calls + 1
         WHERE root_task_id = $1`,
        [input.task.root_task_id, actualReserved],
      );
    }

    await db.query(
      `INSERT INTO ${input.schema}.operations(
         id, task_id, kind, name, request_digest, request, state, reserved_tokens, reserved_ms, attempt_id
       ) VALUES ($1,$2,'model',$3,$4,$5::jsonb,'started',$6,$7,$8)
       ON CONFLICT (task_id, id) DO UPDATE SET state = 'started', attempt_id = EXCLUDED.attempt_id`,
      [operationId, input.task.id, input.route.modelId, reqDigest, JSON.stringify(reqPayload), actualReserved, input.route.maxCallDurationMs, attemptId],
    );

    await db.query(
      `INSERT INTO ${input.schema}.private_model_continuations(
         operation_id, organization_id, task_id, role, route_binding_digest, request_digest, state
       ) VALUES ($1,$2,$3,$4,$5,$6,'started')
       ON CONFLICT (operation_id) DO NOTHING`,
      [operationId, input.task.organization_id, input.task.id, input.route.role, routeDigest, reqDigest],
    );

    return { replay: null, actualReserved };
  });

  if (preState.replay) {
    return {
      operationId,
      response: preState.replay,
      emittedSafeText: preState.replay.message.content,
    };
  }

  const actualReserved = preState.actualReserved ?? 0;

  // 2. Network call with zero DB locks held!
  const filter = new StreamingCredentialFilter([input.secret], input.blockedStrings);
  let emittedSafeText = "";
  let filterTripped = false;
  const abortController = new AbortController();

  await input.eventStore.record(undefined, {
    taskId: input.task.id,
    organizationId: input.task.organization_id,
    agentId: input.task.agent_id,
    eventKey: `turn.started:${input.step}`,
    kind: "turn.started",
    payload: { step: input.step, modelId: input.route.modelId, providerId: input.route.providerId },
    streamEvent: {
      type: "turn.started",
      taskId: input.task.id,
      step: input.step,
      timestamp: new Date().toISOString(),
    },
  });

  let modelResponse: ModelTransportResponse;
  try {
    modelResponse = await callProviderModel({
      route: input.route,
      apiKey: input.secret,
      messages: input.messages,
      tools: input.tools,
      maxOutputTokens: input.route.maxOutputTokens,
      deadlineAt: Date.now() + input.route.maxCallDurationMs,
      allowPrivateEndpoints: input.allowPrivateEndpoints,
      signal: abortController.signal,
      onTextDelta(rawDelta: string) {
        if (filterTripped) return;
        const { safeText, leaked } = filter.push(rawDelta);
        if (leaked) {
          filterTripped = true;
          abortController.abort();
          return;
        }
        if (safeText) {
          emittedSafeText += safeText;
          input.eventStore.emitLiveDelta(input.task.id, {
            type: "text.delta",
            taskId: input.task.id,
            step: input.step,
            delta: safeText,
            timestamp: new Date().toISOString(),
          });
        }
      },
    });
    if (!filterTripped) {
      const flushed = filter.flush();
      if (flushed.leaked) {
        filterTripped = true;
      } else if (flushed.safeText) {
        emittedSafeText += flushed.safeText;
        input.eventStore.emitLiveDelta(input.task.id, {
          type: "text.delta",
          taskId: input.task.id,
          step: input.step,
          delta: flushed.safeText,
          timestamp: new Date().toISOString(),
        });
      }
    }
  } catch (err) {
    if (filterTripped) {
      await handleCredentialLeak(input, operationId, actualReserved);
      throw new PlatformError("CREDENTIAL_REFLECTED", 502, "Model output reflected sensitive credential material and was retracted");
    }
    const code = err instanceof ProviderTransportError ? err.code : "MODEL_CALL_FAILED";
    const status = err instanceof ProviderTransportError ? err.status : 502;
    const message = err instanceof Error ? err.message : "Model execution failed";
    await transaction(input.pool, async (db) => {
      await db.query(
        `UPDATE ${input.schema}.operations SET state = 'failed', error_code = $2, completed_at = now() WHERE id = $1`,
        [operationId, code],
      );
      await db.query(
        `UPDATE ${input.schema}.execution_roots
         SET tokens_reserved = GREATEST(0, tokens_reserved - $2)
         WHERE root_task_id = $1`,
        [input.task.root_task_id, actualReserved],
      );
    });
    throw new PlatformError(code, status, message);
  }

  if (filterTripped) {
    await handleCredentialLeak(input, operationId, actualReserved);
    throw new PlatformError("CREDENTIAL_REFLECTED", 502, "Model output reflected sensitive credential material and was retracted");
  }

  const serializedToolArgs = JSON.stringify(modelResponse.message.tool_calls ?? []);
  const argFilter = new StreamingCredentialFilter([input.secret], input.blockedStrings);
  const argCheck = argFilter.push(serializedToolArgs);
  const argFlush = argFilter.flush();
  if (argCheck.leaked || argFlush.leaked) {
    await handleCredentialLeak(input, operationId, actualReserved);
    throw new PlatformError("CREDENTIAL_REFLECTED", 502, "Model tool call reflected sensitive credential material and was retracted");
  }

  const accountedTokens = modelResponse.usage.totalTokens > 0
    ? modelResponse.usage.totalTokens
    : Math.max(16, Math.ceil(Buffer.byteLength(emittedSafeText || modelResponse.message.content, "utf8") / 4) + input.estimatedInputTokens);

  // 3. Short post-call transaction
  await transaction(input.pool, async (db) => {
    await db.query(
      `UPDATE ${input.schema}.operations
       SET state = 'completed', output = $2::jsonb, accounted_tokens = $3, completed_at = now()
       WHERE id = $1`,
      [operationId, JSON.stringify(modelResponse), accountedTokens],
    );
    await db.query(
      `UPDATE ${input.schema}.private_model_continuations
       SET state = 'completed',
           assistant_digest = $2,
           tool_call_ids = $3::text[],
           completed_at = now()
       WHERE operation_id = $1`,
      [
        operationId,
        sha256Hex(modelResponse.message.content),
        (modelResponse.message.tool_calls ?? []).map((tc) => tc.id),
      ],
    );
    await db.query(
      `UPDATE ${input.schema}.tasks
       SET tokens_used = tokens_used + $2, model_calls = model_calls + 1
       WHERE id = $1`,
      [input.task.id, accountedTokens],
    );
    await db.query(
      `UPDATE ${input.schema}.execution_roots
       SET tokens_used = tokens_used + $2,
           tokens_reserved = GREATEST(0, tokens_reserved - $3)
       WHERE root_task_id = $1`,
      [input.task.root_task_id, accountedTokens, actualReserved],
    );
    if (input.entitlements) {
      await input.entitlements.recordRunUsage(db, {
        organizationId: input.task.organization_id,
        taskId: input.task.id,
        usage: modelResponse.usage,
      });
    }
  });

  input.metrics?.inc("modelCalls", 1);

  return {
    operationId,
    response: modelResponse,
    emittedSafeText: emittedSafeText || modelResponse.message.content,
  };
}

async function handleCredentialLeak(
  input: DispatchStreamingModelInput,
  operationId: string,
  reserveTokens: number,
): Promise<void> {
  await transaction(input.pool, async (db) => {
    await db.query(
      `UPDATE ${input.schema}.operations SET state = 'failed', error_code = 'CREDENTIAL_REFLECTED', completed_at = now() WHERE id = $1`,
      [operationId],
    );
    await db.query(
      `UPDATE ${input.schema}.private_model_continuations SET state = 'rejected', completed_at = now() WHERE operation_id = $1`,
      [operationId],
    );
    await db.query(
      `UPDATE ${input.schema}.execution_roots SET tokens_reserved = GREATEST(0, tokens_reserved - $2) WHERE root_task_id = $1`,
      [input.task.root_task_id, reserveTokens],
    );
  });
  await input.eventStore.record(undefined, {
    taskId: input.task.id,
    organizationId: input.task.organization_id,
    agentId: input.task.agent_id,
    eventKey: `text.retracted:${input.step}`,
    kind: "text.retracted",
    payload: { step: input.step, reason: "CREDENTIAL_REFLECTED" },
    streamEvent: {
      type: "text.retracted",
      taskId: input.task.id,
      step: input.step,
      reason: "CREDENTIAL_REFLECTED",
      timestamp: new Date().toISOString(),
    },
  });
}
