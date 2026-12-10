/**
 * Tools + human-in-the-loop example — a destructive tool suspends the run and
 * resumes only after an approval decision is supplied.
 *
 * Run after `pnpm build`:
 *   node examples/tools-and-approvals.mjs
 */
import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const deleteFile = {
  name: "delete_file",
  description: "Delete a file from the workspace.",
  risk: "destructive",
  requiresApproval: true,
  inputSchema: {
    type: "object",
    required: ["path"],
    additionalProperties: false,
    properties: {
      path: { type: "string", description: "File to delete." },
    },
  },
  execute: async ({ path }) => ({ deleted: path }),
};

const runtime = createAgentRuntime({
  model: createScriptedModelAdapter([
    {
      toolCalls: [
        { callId: "delete-1", name: "delete_file", arguments: { path: "draft.txt" } },
      ],
    },
    { content: "Deleted draft.txt after approval." },
  ]),
  // No onApproval handler: the local adapter suspends and returns Waiting.
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: { principalId: "demo-user", grants: [] },
});

const agent = {
  id: "approval-demo",
  instructions: "Delete files when asked.",
  model: { model: "scripted" },
  tools: [deleteFile],
  limits: { maxTurns: 4, maxToolCalls: 4 },
};

const waiting = await runtime.run(agent, { prompt: "Delete draft.txt." });
if (waiting.status !== "Waiting") {
  throw new Error(`Expected Waiting, got ${waiting.status}`);
}

for (const approval of waiting.pendingApprovals) {
  console.log(
    `approval required: ${approval.toolName}(${JSON.stringify(approval.arguments)})`,
  );
}

// In a real app this decision comes from a UI, chat command, or approval queue.
const completed = await runtime.resume(agent, waiting.state, {
  approvalDecision: {
    approved: true,
    decidedBy: "demo-user",
    reason: "Example auto-approval",
  },
});

console.log("status:", completed.status);
if (completed.status === "Completed") {
  console.log("output:", completed.output);
}
