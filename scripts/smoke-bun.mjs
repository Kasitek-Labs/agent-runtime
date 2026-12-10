/**
 * Bun runtime smoke test: import the built package and run a scripted agent
 * with a tool under Bun. Run after `pnpm build`:
 *   bun scripts/smoke-bun.mjs
 */
import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const runtime = createAgentRuntime({
  model: createScriptedModelAdapter([
    {
      toolCalls: [
        { callId: "bun-1", name: "lookup_menu", arguments: { partySize: 8 } },
      ],
    },
    { content: "Bun smoke: stocked platters for 8." },
  ]),
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: { principalId: "bun-smoke", grants: ["menu:read"] },
});

const result = await runtime.run(
  {
    id: "bun-smoke-agent",
    instructions: "Help with catering.",
    model: { model: "scripted" },
    tools: [
      {
        name: "lookup_menu",
        description: "Lookup platters by party size.",
        requiredGrants: ["menu:read"],
        inputSchema: {
          type: "object",
          required: ["partySize"],
          properties: { partySize: { type: "integer" } },
        },
        execute: async () => ({ available: true }),
      },
    ],
  },
  { prompt: "Platters for 8?" },
);

if (result.status !== "Completed" || result.output !== "Bun smoke: stocked platters for 8.") {
  throw new Error(`Bun smoke failed: ${JSON.stringify(result)}`);
}
console.log("smoke-bun: OK");
