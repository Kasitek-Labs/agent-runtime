/**
 * Support-ticket demo agent, built against the published @kasitek/runtime
 * package (no workspace links).
 *
 * Offline (no API key): a scripted model drives the full loop — look up an
 * order, suspend for approval before issuing a refund, resume, reply.
 *
 * Live: copy .env.example to .env, set OPENAI_API_KEY, same agent/tools.
 */
import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createProviderModelAdapter,
  createScriptedModelAdapter,
} from "@kasitek/runtime";

const ORDERS = {
  "ord-1042": { id: "ord-1042", customer: "Thandi M.", item: "Catering platter", totalZar: 680, status: "delivered" },
};

const lookupOrder = {
  name: "lookup_order",
  description: "Look up an order by id.",
  requiredGrants: ["orders:read"],
  inputSchema: {
    type: "object",
    required: ["orderId"],
    additionalProperties: false,
    properties: { orderId: { type: "string" } },
  },
  execute: async ({ orderId }) => ORDERS[orderId] ?? { error: "order not found" },
};

const issueRefund = {
  name: "issue_refund",
  description: "Issue a refund for an order. Requires human approval.",
  risk: "destructive",
  requiresApproval: true,
  requiredGrants: ["refunds:issue"],
  inputSchema: {
    type: "object",
    required: ["orderId", "amountZar"],
    additionalProperties: false,
    properties: {
      orderId: { type: "string" },
      amountZar: { type: "number", minimum: 0 },
    },
  },
  execute: async ({ orderId, amountZar }) => ({ refunded: orderId, amountZar, status: "refunded" }),
};

const agent = {
  id: "support-agent",
  instructions:
    "You are a support agent. Look up the order first. Only issue a refund when the customer is entitled to one, and state the amount plainly.",
  model: { model: process.env.OPENAI_MODEL ?? "gpt-4o-mini" },
  tools: [lookupOrder, issueRefund],
  limits: { maxTurns: 6, maxToolCalls: 6 },
};

const apiKey = process.env.OPENAI_API_KEY;
const model = apiKey
  ? createProviderModelAdapter({ provider: "openai", apiKey })
  : createScriptedModelAdapter([
      { toolCalls: [{ callId: "t1", name: "lookup_order", arguments: { orderId: "ord-1042" } }] },
      {
        toolCalls: [
          { callId: "t2", name: "issue_refund", arguments: { orderId: "ord-1042", amountZar: 680 } },
        ],
      },
      { content: "Order ord-1042 refunded (ZAR 680). Refund confirmations usually land within 3-5 business days." },
    ]);

const runtime = createAgentRuntime({
  model,
  // No onApproval handler: refund calls suspend the run as Waiting.
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: {
    tenantId: "demo-tenant",
    principalId: "demo-agent",
    grants: ["orders:read", "refunds:issue"],
  },
});

const prompt =
  process.argv.slice(2).join(" ") ||
  "Order ord-1042 arrived wrong. Please check it and refund me in full.";

const first = await runtime.run(agent, { prompt });
if (first.status === "Waiting") {
  for (const approval of first.pendingApprovals) {
    console.log(`approval required: ${approval.toolName}(${JSON.stringify(approval.arguments)})`);
  }
  // In a real app this decision comes from your approval UI/queue.
  const completed = await runtime.resume(agent, first.state, {
    approvalDecision: { approved: true, decidedBy: "demo-operator", reason: "Demo auto-approval" },
  });
  console.log("status:", completed.status);
  if (completed.status === "Completed") console.log(completed.output);
} else if (first.status === "Completed") {
  console.log("status:", first.status);
  console.log(first.output);
} else {
  console.error(JSON.stringify(first, null, 2));
  process.exitCode = 1;
}
