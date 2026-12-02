import * as restate from "@restatedev/restate-sdk";
import type { Pool } from "pg";
import { PlatformError, requestDigest, sha256Hex } from "../../contracts/primitives";
import { AGENT_RUN_WORKFLOW, restateServiceName } from "../../contracts/restate-names";
import type { HarnessMessage } from "../../contracts/model-messages";
import type {
  CapabilityProvider,
  EntitlementsPort,
  KernelHooks,
  RedactionScopeProvider,
  RegisteredTool,
} from "../../contracts/plugins";
import type { SandboxDriver } from "../../contracts/executor";
import type { RuntimeConfig } from "../../infrastructure/config";
import { containsCredentialReflection } from "../../infrastructure/credential-reflection";
import { transaction } from "../../infrastructure/database";
import type { ConnectionVault } from "../../infrastructure/vault";
import type { RestateClient } from "../../infrastructure/restate-client";
import type { EventStore } from "../../observability/event-store";
import type { RuntimeMetrics } from "../../observability/metrics";
import { resolveToolsForAgent } from "../../capabilities/tool-registry";
import { ToolReviewStore } from "../../capabilities/tool-reviews";
import { createMemoryTools } from "../../capabilities/memory-tools";
import { ContextBuilder, principalMemoryAccountId } from "../context/context-builder";
import type { DelegationStore } from "../delegation/delegation-store";
import { TaskLifecycleStore } from "../lifecycle/task-lifecycle";
import type { MemoryStore } from "../memory/memory-store";
import { ModelProviderResolver } from "../models/provider-resolver";
import { invokeStreamingModel } from "../models/streaming-dispatch";

export interface AgentRunKernelDeps {
  pool: Pool;
  schema: string;
  config: RuntimeConfig;
  vault: ConnectionVault;
  eventStore: EventStore;
  metrics: RuntimeMetrics;
  memoryStore: MemoryStore;
  delegationStore: DelegationStore;
  sandboxDriver: SandboxDriver;
  restate?: RestateClient;
  entitlements?: EntitlementsPort;
  capabilityProviders?: CapabilityProvider[];
  redactionScopes?: RedactionScopeProvider[];
  kernelHooks?: KernelHooks;
}

interface ReviewResolutionPayload {
  decision: "approved" | "rejected";
  requestDigest?: string;
  note?: string | null;
}

export function createAgentRunWorkflow(deps: AgentRunKernelDeps) {
  const lifecycle = new TaskLifecycleStore(deps.pool, deps.schema, deps.eventStore, deps.metrics);
  const contextBuilder = new ContextBuilder(deps.pool, deps.schema, deps.memoryStore, deps.redactionScopes);
  const modelResolver = new ModelProviderResolver(deps.pool, deps.schema, deps.vault, deps.config);
  const reviewStore = new ToolReviewStore(deps.pool, deps.schema, deps.restate);

  return restate.workflow({
    name: restateServiceName(AGENT_RUN_WORKFLOW),
    handlers: {
      run: async (ctx: restate.WorkflowContext, payload: { taskId: string }) => {
        const taskId = payload.taskId || ctx.key;
        const canRun = await ctx.run("ensure-running", () => lifecycle.ensureRunning(taskId));
        if (!canRun) {
          return { taskId, settled: true };
        }

        const workingMessages: HarnessMessage[] = [];
        const maxSteps = 12;

        try {
          for (let step = 1; step <= maxSteps; step += 1) {
            const stateSnapshot = await ctx.run(`load-step-${step}`, async () => {
              const { task, configuration } = await lifecycle.loadTaskWithConfig(taskId);
              const cancel = await lifecycle.isCancelRequested(taskId);
              return { task, configuration, cancel };
            });

            if (stateSnapshot.cancel) {
              await ctx.run(`settle-cancelled-${step}`, () =>
                lifecycle.settle({ taskId, state: "cancelled", output: null, errorCode: "CANCELLED_BY_CALLER" }),
              );
              return { taskId, state: "cancelled" };
            }

            if (new Date(stateSnapshot.task.deadline_at).getTime() <= Date.now()) {
              await ctx.run(`settle-deadline-${step}`, () =>
                lifecycle.settle({ taskId, state: "incomplete", output: null, errorCode: "DEADLINE_EXCEEDED" }),
              );
              return { taskId, state: "incomplete" };
            }

            const { task, configuration } = stateSnapshot;

            // Assemble registered tools for this agent
            const toolBundle = await ctx.run(`tools-step-${step}`, async () => {
              const base = await resolveToolsForAgent(
                {
                  pool: deps.pool,
                  schema: deps.schema,
                  vault: deps.vault,
                  sandboxDriver: deps.sandboxDriver,
                  capabilityProviders: deps.capabilityProviders,
                },
                { organizationId: task.organization_id, agentId: task.agent_id, configuration },
              );
              const toolNames: Array<{ name: string; definition: unknown; requiresApproval: boolean }> = [];
              for (const [name, entry] of base.tools.entries()) {
                toolNames.push({ name, definition: entry.definition, requiresApproval: Boolean(entry.requiresApproval) });
              }
              return { count: base.tools.size, names: toolNames.map((t) => t.name) };
            });

            // Re-hydrate live tool instances locally (non-serializable execute fns live outside durable snapshot)
            const resolvedTools = await resolveToolsForAgent(
              {
                pool: deps.pool,
                schema: deps.schema,
                vault: deps.vault,
                sandboxDriver: deps.sandboxDriver,
                capabilityProviders: deps.capabilityProviders,
              },
              { organizationId: task.organization_id, agentId: task.agent_id, configuration },
            );
            const liveTools = resolvedTools.tools;

            if (configuration.memory.enabled) {
              const accountId = principalMemoryAccountId(task.principal);
              if (accountId) {
                for (const memTool of createMemoryTools(deps.memoryStore, {
                  organizationId: task.organization_id,
                  agentId: task.agent_id,
                  accountId,
                  ttlSeconds: configuration.memory.ttlSeconds,
                })) {
                  const needsApproval = configuration.toolsRequiringApproval.includes(memTool.definition.name);
                  liveTools.set(memTool.definition.name, { ...memTool, requiresApproval: needsApproval });
                }
              }
            }
            if (configuration.capabilities.delegation.enabled) {
              const delTool = deps.delegationStore.createDelegationTool(task);
              const needsApproval = configuration.toolsRequiringApproval.includes(delTool.definition.name);
              liveTools.set(delTool.definition.name, { ...delTool, requiresApproval: needsApproval });
            }

            const toolDefinitions = [...liveTools.values()].map((t) => t.definition);

            const hookBefore = deps.kernelHooks?.beforeModelCall
              ? await ctx.run(`before-model-${step}`, () =>
                  deps.kernelHooks!.beforeModelCall!({ task, step, messages: workingMessages }),
                )
              : undefined;

            // Build immutable context snapshot + dispatch streaming model outside DB locks
            const modelStep = await ctx.run(`model-step-${step}`, async () => {
              const built = await contextBuilder.buildStepContext({
                task,
                configuration,
                step,
                workingMessages,
                additionalSystemInstructions: hookBefore?.additionalSystemInstructions,
              });
              const target = await modelResolver.resolveForAgent(task.organization_id, configuration);
              return invokeStreamingModel({
                pool: deps.pool,
                schema: deps.schema,
                eventStore: deps.eventStore,
                metrics: deps.metrics,
                entitlements: deps.entitlements,
                allowPrivateEndpoints: deps.config.ALLOW_PRIVATE_MODEL_ENDPOINTS,
                task,
                step,
                route: target.route,
                secret: target.secret,
                messages: built.messages,
                tools: toolDefinitions,
                blockedStrings: built.blockedStrings,
                estimatedInputTokens: built.estimatedTokens,
              });
            });

            // Optional post-turn guardrail / hook
            if (deps.kernelHooks?.afterTurn) {
              const verdict = await ctx.run(`after-turn-${step}`, () =>
                deps.kernelHooks!.afterTurn!({
                  task,
                  step,
                  assistantContent: modelStep.emittedSafeText,
                  finishReason: modelStep.response.finishReason,
                }),
              );
              if (verdict?.quarantine) {
                await ctx.run(`quarantine-${step}`, async () => {
                  await deps.eventStore.record(undefined, {
                    taskId,
                    organizationId: task.organization_id,
                    agentId: task.agent_id,
                    eventKey: `text.retracted:quarantine:${step}`,
                    kind: "text.retracted",
                    payload: { step, reason: verdict.reasonCode ?? "OUTPUT_QUARANTINED" },
                    streamEvent: {
                      type: "text.retracted",
                      taskId,
                      step,
                      reason: verdict.reasonCode ?? "OUTPUT_QUARANTINED",
                      timestamp: new Date().toISOString(),
                    },
                  });
                  await lifecycle.settle({
                    taskId,
                    state: "refused",
                    output: null,
                    errorCode: verdict.reasonCode ?? "OUTPUT_QUARANTINED",
                  });
                });
                return { taskId, state: "refused" };
              }
            }

            await ctx.run(`turn-completed-evt-${step}`, () =>
              deps.eventStore.record(undefined, {
                taskId,
                organizationId: task.organization_id,
                agentId: task.agent_id,
                eventKey: `turn.completed:${step}`,
                kind: "turn.completed",
                payload: { step, finishReason: modelStep.response.finishReason, toolCount: toolBundle.count },
                streamEvent: {
                  type: "turn.completed",
                  taskId,
                  step,
                  finishReason: modelStep.response.finishReason,
                  timestamp: new Date().toISOString(),
                },
              }),
            );

            const toolCalls = modelStep.response.message.tool_calls ?? [];
            if (toolCalls.length === 0) {
              // Final assistant turn — append message & settle completed
              await ctx.run(`finalize-${step}`, async () => {
                await lifecycle.appendConversationMessage({
                  organizationId: task.organization_id,
                  conversationId: task.conversation_id,
                  taskId,
                  role: "assistant",
                  content: modelStep.emittedSafeText,
                });
                await lifecycle.settle({
                  taskId,
                  state: "completed",
                  output: modelStep.emittedSafeText,
                  errorCode: null,
                });
              });
              return { taskId, state: "completed", output: modelStep.emittedSafeText };
            }

            // Record assistant tool-call message
            workingMessages.push({
              role: "assistant",
              content: modelStep.emittedSafeText,
              tool_calls: toolCalls,
            });
            await ctx.run(`persist-assistant-tc-${step}`, () =>
              lifecycle.appendConversationMessage({
                organizationId: task.organization_id,
                conversationId: task.conversation_id,
                taskId,
                role: "assistant",
                content: modelStep.emittedSafeText,
                toolCalls,
              }),
            );

            // Execute requested tools sequentially inside the durable turn
            for (const [idx, call] of toolCalls.entries()) {
              const operationId = `${taskId}:tool:${step}:${idx}:${call.id}`;
              const registered = liveTools.get(call.name);

              await ctx.run(`tool-proposed-${step}-${idx}`, () =>
                deps.eventStore.record(undefined, {
                  taskId,
                  organizationId: task.organization_id,
                  agentId: task.agent_id,
                  eventKey: `tool.proposed:${operationId}`,
                  kind: "tool.proposed",
                  payload: { step, operationId, toolName: call.name, arguments: call.arguments },
                  streamEvent: {
                    type: "tool.proposed",
                    taskId,
                    step,
                    operationId,
                    toolName: call.name,
                    arguments: call.arguments,
                    timestamp: new Date().toISOString(),
                  },
                }),
              );

              if (!registered) {
                const missingOut = JSON.stringify({ error: "UNKNOWN_TOOL", tool: call.name });
                workingMessages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: missingOut });
                await ctx.run(`tool-missing-${step}-${idx}`, () =>
                  lifecycle.appendConversationMessage({
                    organizationId: task.organization_id,
                    conversationId: task.conversation_id,
                    taskId,
                    role: "tool",
                    content: missingOut,
                    toolCallId: call.id,
                  }),
                );
                continue;
              }

              // Durable human-in-the-loop approval via Restate awakeable
              if (registered.requiresApproval) {
                const awakeable = ctx.awakeable<ReviewResolutionPayload>();
                const review = await ctx.run(`request-approval-${step}-${idx}`, () =>
                  transaction(deps.pool, async (db) => {
                    const rec = await reviewStore.createOrLoadReview(db, {
                      organizationId: task.organization_id,
                      taskId,
                      rootTaskId: task.root_task_id,
                      operationId,
                      toolName: call.name,
                      bindingId: registered.bindingId ?? null,
                      bindingDigest: registered.bindingDigest,
                      arguments: call.arguments,
                      awakeableId: awakeable.id,
                    });
                    await db.query(
                      `UPDATE ${deps.schema}.tasks SET state = 'waiting_review', updated_at = now() WHERE id = $1`,
                      [taskId],
                    );
                    await deps.eventStore.record(db, {
                      taskId,
                      organizationId: task.organization_id,
                      agentId: task.agent_id,
                      eventKey: `tool.approval_required:${rec.id}`,
                      kind: "tool.approval_required",
                      payload: {
                        reviewId: rec.id,
                        operationId,
                        toolName: call.name,
                        requestDigest: rec.requestDigest,
                        bindingDigest: rec.bindingDigest,
                      },
                      streamEvent: {
                        type: "tool.approval_required",
                        taskId,
                        reviewId: rec.id,
                        operationId,
                        toolName: call.name,
                        requestDigest: rec.requestDigest,
                        bindingDigest: rec.bindingDigest,
                        arguments: call.arguments,
                        expiresAt: rec.expiresAt,
                        timestamp: new Date().toISOString(),
                      },
                    });
                    deps.metrics.inc("approvalsRequested", 1);
                    return rec;
                  }),
                );

                const resolution = await awakeable.promise;
                await ctx.run(`record-decision-${step}-${idx}`, async () => {
                  await lifecycle.updateState(taskId, "running");
                  await deps.eventStore.record(undefined, {
                    taskId,
                    organizationId: task.organization_id,
                    agentId: task.agent_id,
                    eventKey: `tool.decided:${review.id}`,
                    kind: "tool.decided",
                    payload: { reviewId: review.id, decision: resolution.decision },
                    streamEvent: {
                      type: "tool.decided",
                      taskId,
                      reviewId: review.id,
                      operationId,
                      decision: resolution.decision,
                      timestamp: new Date().toISOString(),
                    },
                  });
                });

                if (resolution.decision !== "approved") {
                  const rejectedOut = JSON.stringify({
                    error: "TOOL_APPROVAL_REJECTED",
                    reviewId: review.id,
                    note: resolution.note ?? null,
                  });
                  workingMessages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: rejectedOut });
                  await ctx.run(`tool-rejected-msg-${step}-${idx}`, () =>
                    lifecycle.appendConversationMessage({
                      organizationId: task.organization_id,
                      conversationId: task.conversation_id,
                      taskId,
                      role: "tool",
                      content: rejectedOut,
                      toolCallId: call.id,
                    }),
                  );
                  continue;
                }
              }

              // Execute tool step deterministically inside ctx.run
              const execOutcome = await ctx.run(`exec-tool-${step}-${idx}`, () =>
                executeRegisteredTool({
                  pool: deps.pool,
                  schema: deps.schema,
                  eventStore: deps.eventStore,
                  metrics: deps.metrics,
                  taskId,
                  organizationId: task.organization_id,
                  agentId: task.agent_id,
                  conversationId: task.conversation_id,
                  operationId,
                  step,
                  toolCallId: call.id,
                  tool: registered,
                  args: call.arguments,
                  lifecycle,
                }),
              );

              workingMessages.push({
                role: "tool",
                tool_call_id: call.id,
                name: call.name,
                content: execOutcome.serializedOutput,
              });
            }
          }

          await ctx.run("settle-max-steps", () =>
            lifecycle.settle({ taskId, state: "incomplete", output: null, errorCode: "MAX_STEPS_EXCEEDED" }),
          );
          return { taskId, state: "incomplete" };
        } catch (err) {
          const code = err instanceof PlatformError ? err.code : "WORKFLOW_EXECUTION_FAILED";
          const msg = err instanceof Error ? err.message : "Run failed";
          await ctx.run("settle-error", () =>
            lifecycle.settle({ taskId, state: "failed", output: msg, errorCode: code }),
          );
          return { taskId, state: "failed", errorCode: code };
        }
      },
    },
  });
}

async function executeRegisteredTool(input: {
  pool: Pool;
  schema: string;
  eventStore: EventStore;
  metrics: RuntimeMetrics;
  taskId: string;
  organizationId: string;
  agentId: string;
  conversationId: string;
  operationId: string;
  step: number;
  toolCallId: string;
  tool: RegisteredTool;
  args: Record<string, unknown>;
  lifecycle: TaskLifecycleStore;
}): Promise<{ ok: boolean; serializedOutput: string }> {
  const reqDigest = requestDigest({ tool: input.tool.definition.name, args: input.args });
  const existing = await input.pool.query<{ state: string; output: unknown }>(
    `SELECT state, output FROM ${input.schema}.operations WHERE task_id = $1 AND id = $2`,
    [input.taskId, input.operationId],
  );
  if (existing.rowCount && existing.rows[0]!.state === "completed") {
    const serialized = JSON.stringify(existing.rows[0]!.output ?? {});
    return { ok: true, serializedOutput: serialized };
  }

  await input.pool.query(
    `INSERT INTO ${input.schema}.operations(
       id, task_id, kind, name, request_digest, request, state, reserved_ms, attempt_id
     ) VALUES ($1,$2,'tool',$3,$4,$5::jsonb,'started',30000,$6)
     ON CONFLICT (task_id, id) DO NOTHING`,
    [input.operationId, input.taskId, input.tool.definition.name, reqDigest, JSON.stringify(input.args), sha256Hex(input.operationId).slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5")],
  ).catch(async () => {
    await input.pool.query(
      `INSERT INTO ${input.schema}.operations(
         id, task_id, kind, name, request_digest, request, state, reserved_ms, attempt_id
       ) VALUES ($1,$2,'tool',$3,$4,$5::jsonb,'started',30000,gen_random_uuid())
       ON CONFLICT (task_id, id) DO NOTHING`,
      [input.operationId, input.taskId, input.tool.definition.name, reqDigest, JSON.stringify(input.args)],
    );
  });

  let outcome: { ok: boolean; output: unknown; errorCode?: string };
  try {
    outcome = await input.tool.execute(input.args, {
      organizationId: input.organizationId,
      taskId: input.taskId,
      agentId: input.agentId,
      operationId: input.operationId,
    });
  } catch (err) {
    outcome = {
      ok: false,
      errorCode: err instanceof PlatformError ? err.code : "TOOL_EXECUTION_ERROR",
      output: { error: err instanceof Error ? err.message : "Tool execution failed" },
    };
  }

  const serializedOutput = typeof outcome.output === "string" ? outcome.output : JSON.stringify(outcome.output ?? {});
  if (containsCredentialReflection(serializedOutput, [])) {
    outcome = { ok: false, errorCode: "CREDENTIAL_REFLECTED", output: { error: "CREDENTIAL_REFLECTED" } };
  }

  await transaction(input.pool, async (db) => {
    await db.query(
      `UPDATE ${input.schema}.operations
       SET state = $2, output = $3::jsonb, error_code = $4, completed_at = now()
       WHERE id = $1`,
      [input.operationId, outcome.ok ? "completed" : "failed", JSON.stringify(outcome.output ?? {}), outcome.errorCode ?? null],
    );
    await db.query(
      `UPDATE ${input.schema}.tasks SET tool_calls = tool_calls + 1, updated_at = now() WHERE id = $1`,
      [input.taskId],
    );
  });

  await input.lifecycle.appendConversationMessage({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    taskId: input.taskId,
    role: "tool",
    content: serializedOutput,
    toolCallId: input.toolCallId,
  });

  await input.eventStore.record(undefined, {
    taskId: input.taskId,
    organizationId: input.organizationId,
    agentId: input.agentId,
    eventKey: `tool.result:${input.operationId}`,
    kind: "tool.result",
    payload: { step: input.step, operationId: input.operationId, toolName: input.tool.definition.name, ok: outcome.ok },
    streamEvent: {
      type: "tool.result",
      taskId: input.taskId,
      step: input.step,
      operationId: input.operationId,
      toolName: input.tool.definition.name,
      ok: outcome.ok,
      preview: serializedOutput.slice(0, 240),
      timestamp: new Date().toISOString(),
    },
  });

  input.metrics.inc("toolCalls", 1);
  return { ok: outcome.ok, serializedOutput };
}
