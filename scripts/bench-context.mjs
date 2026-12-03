import { buildContextWithCompaction } from "../dist/index.js";

function makeMessages(count, chars) {
  const text = "word ".repeat(Math.floor(chars / 5));
  const messages = [];
  for (let i = 0; i < count; i += 1) {
    messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Message ${i}: ${text}`,
    });
  }
  return messages;
}

const messages = makeMessages(2000, 2000);
const agent = {
  id: "bench-context",
  instructions: "You are a helpful agent.",
  model: { model: "bench", maxOutputTokens: 16_000 },
  context: { contextWindow: 1_000_000, keepRecentTurns: 8 },
};

const samples = [];
let last;
for (let i = 0; i < 20; i += 1) {
  const start = performance.now();
  last = await buildContextWithCompaction({
    runId: `bench-${i}`,
    identity: { principalId: "bench", grants: [] },
    instructions: agent.instructions,
    messages,
    authorizedTools: [],
    agent,
  });
  samples.push(performance.now() - start);
}
samples.sort((a, b) => a - b);

console.log(
  JSON.stringify(
    {
      fixtureMessages: messages.length,
      inputTokensBefore: last.compactionStats.tokensBefore,
      inputTokensAfter: last.compactionStats.tokensAfter,
      estimatedInputTokens: last.estimatedInputTokens,
      contextWindow: last.compactionStats.contextWindow,
      usageRatio: last.compactionStats.usageRatio,
      compactionTrigger: last.compactionStats.trigger,
      compactionSummary: last.compactionStats.summary,
      droppedTurns: last.compactionStats.droppedTurns,
      latencyP50Ms: Number(samples[Math.floor(samples.length / 2)].toFixed(2)),
      latencyP95Ms: Number(samples[Math.floor(samples.length * 0.95)].toFixed(2)),
    },
    null,
    2,
  ),
);
