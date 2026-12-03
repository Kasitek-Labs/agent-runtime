import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createOpenAICompatibleFetchAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const args = process.argv.slice(2);
const live = args.includes("--live");
const promptArg = args.filter((a) => a !== "--live").join(" ").trim();
const prompt = promptArg || "Do you have platters for eight people?";

const lookupMenuTool = {
  name: "lookup_menu",
  description: "Look up available catering platters for a given party size.",
  requiredGrants: ["menu:read"],
  inputSchema: {
    type: "object",
    required: ["partySize"],
    additionalProperties: false,
    properties: {
      partySize: { type: "integer", minimum: 1, maximum: 500 },
    },
  },
  execute: async (input) => ({
    partySize: input.partySize,
    available: true,
    platters: [
      { name: "Mediterranean Mezze Platter", serves: 8, priceZar: 680 },
      { name: "Charred Chicken & Herb Platter", serves: 10, priceZar: 890 },
    ],
  }),
};

const model = live
  ? createOpenAICompatibleFetchAdapter({
      apiKey: process.env.OPENAI_API_KEY ?? "",
      baseUrl: process.env.OPENAI_BASE_URL,
    })
  : createScriptedModelAdapter([
      {
        toolCalls: [{ callId: "call_menu_8", name: "lookup_menu", arguments: { partySize: 8 } }],
      },
      {
        chunks: [
          "Yes — for 8 people we have the Mediterranean Mezze Platter (serves 8, ZAR 680) ",
          "and the Charred Chicken & Herb Platter (serves 10, ZAR 890).",
        ],
      },
    ]);

const runtime = createAgentRuntime({
  model,
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: {
    tenantId: "demo-tenant",
    principalId: "cli-user",
    grants: ["menu:read"],
  },
});

const agent = {
  id: "catering-assistant",
  instructions: "You are a helpful catering assistant. Use lookup_menu when asked about platters.",
  model: { model: process.env.OPENAI_MODEL ?? "gpt-4o-mini" },
  tools: [lookupMenuTool],
  limits: { maxTurns: 6, maxToolCalls: 6 },
};

const stream = runtime.stream(agent, { prompt });
for await (const event of stream) {
  if (event.type === "text.delta") {
    process.stdout.write(event.delta);
  } else if (event.type === "tool.requested") {
    process.stderr.write(`[tool] ${event.toolName}(${JSON.stringify(event.arguments)})\n`);
  }
}

const outcome = await stream.result;
process.stdout.write("\n");
if (outcome.status !== "Completed") {
  console.error("Run did not complete:", outcome);
  process.exit(1);
}
process.stderr.write(
  `[done] status=${outcome.status} turns=${outcome.counters.turns} tools=${outcome.counters.toolCalls} tokens=${outcome.counters.totalTokens}\n`,
);
