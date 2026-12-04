import {
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
  InMemoryAgentSessionStore,
} from "../dist/index.js";

const worker = {
  id: "worker",
  instructions: "Do the task.",
  model: { model: "scripted" },
};

function message(agentId, content) {
  const sessionId = "bench-parent";
  return {
    id: crypto.randomUUID(),
    sessionId,
    from: { sessionId, agentId: "parent", kind: "agent" },
    to: { sessionId, agentId, kind: "agent" },
    type: "task",
    content,
    createdAtMs: Date.now(),
  };
}

async function runBatch(size) {
  const model = createScriptedModelAdapter(
    Array.from({ length: size }, () => ({ content: "ok" })),
  );
  const port = createLocalAgentSessionPort({
    model,
    executionAdapter: createLocalExecutionAdapter(),
    identity: { principalId: "bench", grants: [] },
    agents: { worker },
    policy: { maxConcurrentSessions: size },
  });
  const start = performance.now();
  const handles = await Promise.all(
    Array.from({ length: size }, (_, index) =>
      port.spawn({
        agentId: "worker",
        agent: worker,
        mode: "task",
        task: message("worker", `task ${index}`),
        context: { mode: "none" },
      }),
    ),
  );
  await Promise.all(handles.map((handle) => handle.wait({ for: "completion" })));
  for (const handle of handles) await handle.close();
  return performance.now() - start;
}

async function runMailboxBatch(size) {
  const store = new InMemoryAgentSessionStore();
  const sessionId = `bench-mailbox-${crypto.randomUUID()}`;
  await store.create({
    sessionId,
    rootSessionId: sessionId,
    agentId: "worker",
    mode: "session",
    status: "running",
    depth: 0,
    createdAtMs: Date.now(),
    updatedAtMs: Date.now(),
  });
  const start = performance.now();
  for (let index = 0; index < size; index += 1) {
    await store.appendMessage(sessionId, {
      id: crypto.randomUUID(),
      sessionId,
      from: { sessionId, agentId: "parent", kind: "agent" },
      to: { sessionId, agentId: "worker", kind: "agent" },
      type: "message",
      content: `message ${index}`,
      sequence: index + 1,
      createdAtMs: Date.now(),
    });
  }
  await store.listMessages(sessionId);
  return performance.now() - start;
}

const sequential = [];
for (let i = 0; i < 10; i += 1) sequential.push(await runBatch(5));
const parallel = [];
for (let i = 0; i < 10; i += 1) parallel.push(await runBatch(10));

const mailboxDurations = [];
for (let i = 0; i < 10; i += 1) mailboxDurations.push(await runMailboxBatch(1000));

const p = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor((q / 100) * (sorted.length - 1))].toFixed(2));
};

console.log(
  JSON.stringify(
    {
      sequential5P50Ms: p(sequential, 50),
      sequential5P95Ms: p(sequential, 95),
      parallel10P50Ms: p(parallel, 50),
      parallel10P95Ms: p(parallel, 95),
      mailboxMessagesPerSecond: Number(
        (1000 / (mailboxDurations.reduce((a, b) => a + b, 0) / mailboxDurations.length / 1000)).toFixed(0),
      ),
    },
    null,
    2,
  ),
);
