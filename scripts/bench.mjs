import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentRuntime,
  createLocalExecutionAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function makeAgent() {
  return {
    id: "bench-agent",
    instructions: "Use lookup_menu and summarize concisely.",
    model: { model: "scripted" },
    tools: [
      {
        name: "lookup_menu",
        description: "Lookup menu",
        requiredGrants: ["menu:read"],
        inputSchema: {
          type: "object",
          required: ["partySize"],
          properties: { partySize: { type: "integer", minimum: 1 } },
        },
        execute: async (args) => ({ ok: true, partySize: args.partySize }),
      },
    ],
  };
}

function makeTurns() {
  return [
    { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: { partySize: 8 } }] },
    { content: "Platters available." },
  ];
}

async function benchColdStart(trials = 10) {
  const times = [];
  for (let i = 0; i < trials; i += 1) {
    const t0 = performance.now();
    execFileSync(
      process.execPath,
      ["--input-type=module", "-e", "await import('./dist/index.js');"],
      { cwd: ROOT, stdio: "ignore" },
    );
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    trials,
    p50Ms: Number(percentile(times, 50).toFixed(2)),
    p95Ms: Number(percentile(times, 95).toFixed(2)),
  };
}

async function benchSingleRuns(adapterName, makeAdapter, iterations = 500) {
  const agent = makeAgent();
  const identity = { principalId: "bench", grants: ["menu:read"] };

  // Warmup
  for (let i = 0; i < 50; i += 1) {
    const rt = createAgentRuntime({
      model: createScriptedModelAdapter(makeTurns()),
      executionAdapter: makeAdapter(),
      defaultIdentity: identity,
    });
    await rt.run(agent, { prompt: "Platters for 8?" });
  }

  const samples = [];
  const tStart = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const rt = createAgentRuntime({
      model: createScriptedModelAdapter(makeTurns()),
      executionAdapter: makeAdapter(),
      defaultIdentity: identity,
    });
    const out = await rt.run(agent, { prompt: "Platters for 8?" });
    if (out.status !== "Completed") throw new Error(`Unexpected status ${out.status}`);
    samples.push(performance.now() - t0);
  }
  const totalMs = performance.now() - tStart;
  samples.sort((a, b) => a - b);
  return {
    adapter: adapterName,
    iterations,
    runsPerSec: Math.round((iterations / totalMs) * 1000),
    p50Ms: Number(percentile(samples, 50).toFixed(3)),
    p95Ms: Number(percentile(samples, 95).toFixed(3)),
    p99Ms: Number(percentile(samples, 99).toFixed(3)),
  };
}

async function benchConcurrency(concurrency) {
  const agent = makeAgent();
  const identity = { principalId: "bench", grants: ["menu:read"] };
  const beforeRssMb = process.memoryUsage().rss / (1024 * 1024);
  const t0 = performance.now();

  const tasks = Array.from({ length: concurrency }, (_, i) => {
    const rt = createAgentRuntime({
      model: createScriptedModelAdapter(makeTurns()),
      executionAdapter: createLocalExecutionAdapter(),
      defaultIdentity: identity,
    });
    return rt.run(agent, { runId: `conc-${concurrency}-${i}`, prompt: "Platters for 8?" });
  });

  const outcomes = await Promise.all(tasks);
  const elapsedMs = performance.now() - t0;
  const afterRssMb = process.memoryUsage().rss / (1024 * 1024);
  for (const out of outcomes) {
    if (out.status !== "Completed") throw new Error(`Concurrent run failed: ${out.status}`);
  }
  return {
    concurrency,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    runsPerSec: Math.round((concurrency / elapsedMs) * 1000),
    rssMb: Number(afterRssMb.toFixed(1)),
    rssDeltaMb: Number((afterRssMb - beforeRssMb).toFixed(1)),
  };
}

const results = {
  runtime: `${process.release?.name ?? "js"} ${process.version}`,
  platform: `${process.platform} ${process.arch}`,
  coldStart: await benchColdStart(),
  sequential: [
    await benchSingleRuns("local", () => createLocalExecutionAdapter()),
    await benchSingleRuns("replay-test", () => createReplayTestAdapter()),
  ],
  concurrent: [await benchConcurrency(100), await benchConcurrency(1000)],
};

console.log(JSON.stringify(results, null, 2));
