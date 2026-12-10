import {
  createAgentRuntime,
  createProviderModelAdapter,
  createScriptedModelAdapter,
} from "@kasitek/runtime";

const apiKey = process.env.OPENAI_API_KEY;

const model = apiKey
  ? createProviderModelAdapter({ provider: "openai", apiKey })
  : createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "clock-1", name: "get_time", arguments: {} },
        ],
      },
      {
        content:
          "The get_time tool ran. Set OPENAI_API_KEY in .env to use a live model.",
      },
    ]);

const getTime = {
  name: "get_time",
  description: "Get the current time.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  execute: async () => ({ time: new Date().toISOString() }),
};

const runtime = createAgentRuntime({ model });

const prompt = process.argv.slice(2).join(" ") || "What time is it?";
const result = await runtime.run(
  {
    id: "starter-agent",
    instructions: "You are a helpful assistant. Use tools when useful.",
    model: { model: process.env.OPENAI_MODEL ?? "gpt-4o-mini" },
    tools: [getTime],
    limits: { maxTurns: 6, maxToolCalls: 6 },
  },
  { prompt },
);

if (result.status === "Completed") {
  console.log(result.output);
} else {
  console.error(JSON.stringify(result, null, 2));
  process.exitCode = 1;
}
