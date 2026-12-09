/**
 * Streaming example — consumes public run events as they are produced.
 *
 * Run after `pnpm build`:
 *   node examples/streaming.mjs
 */
import {
  createAgentRuntime,
  createScriptedModelAdapter,
} from "../dist/index.js";

const runtime = createAgentRuntime({
  model: createScriptedModelAdapter([
    {
      chunks: [
        "Streaming works: ",
        "each model chunk ",
        "arrives as a text.delta event.",
      ],
    },
  ]),
});

const agent = {
  id: "streaming-demo",
  instructions: "Answer briefly.",
  model: { model: "scripted" },
};

const stream = runtime.stream(agent, { prompt: "Show me streaming." });

for await (const event of stream) {
  if (event.type === "text.delta") {
    process.stdout.write(event.delta);
  }
}
process.stdout.write("\n");

const outcome = await stream.result;
console.log("status:", outcome.status);
console.log("runId:", outcome.runId);
