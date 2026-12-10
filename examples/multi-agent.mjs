/**
 * Multi-agent example — a supervisor delegates a task to a specialist agent
 * with `createDelegationTool`, and the child run uses the same runtime.
 *
 * Run after `pnpm build`:
 *   node examples/multi-agent.mjs
 */
import {
  createAgentRuntime,
  createDelegationTool,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const runtime = createAgentRuntime({
  // Scripted turns are consumed in order: supervisor tool call, specialist
  // answer, then the supervisor's final answer.
  model: createScriptedModelAdapter([
    {
      toolCalls: [
        {
          callId: "delegate-1",
          name: "delegate_to_billing",
          arguments: { prompt: "What is the refund window?" },
        },
      ],
    },
    { content: "Refunds are available within 30 days." },
    { content: "Billing says: refunds are available within 30 days." },
  ]),
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: { principalId: "demo-user", grants: [] },
});

const billingAgent = {
  id: "billing-specialist",
  name: "Billing specialist",
  instructions: "Answer billing questions precisely.",
  model: { model: "scripted" },
};

const delegateToBilling = createDelegationTool({
  name: "delegate_to_billing",
  description: "Delegate a billing question to the billing specialist.",
  targetAgent: billingAgent,
});

const supervisor = {
  id: "supervisor",
  instructions: "Delegate billing questions to the billing specialist.",
  model: { model: "scripted" },
  tools: [delegateToBilling],
  limits: { maxTurns: 4, maxToolCalls: 2 },
};

const result = await runtime.run(supervisor, {
  prompt: "What is the refund window?",
});

console.log("status:", result.status);
if (result.status === "Completed") {
  console.log("output:", result.output);
}
