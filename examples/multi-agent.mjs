import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConversationRouter,
  createAgentRuntime,
  createLocalAgentSessionPort,
  createLocalExecutionAdapter,
  createOpenAICompatibleFetchAdapter,
  createScriptedModelAdapter,
  createSessionTaskTool,
} from "../dist/index.js";
import {
  FileAgentSessionStore,
  FileConversationStore,
} from "../dist/node/adapters/session/file-store.js";

const live = process.argv.includes("--live");
const keep = process.argv.includes("--keep");
const dir = await mkdtemp(join(tmpdir(), "kasitek-multi-agent-"));
const storePath = join(dir, "sessions.json");
const identity = { principalId: "demo-user", grants: [] };

function message(sessionId, agentId, content, type = "task") {
  return {
    id: crypto.randomUUID(),
    sessionId,
    from: { sessionId, agentId: "parent", kind: "agent" },
    to: { sessionId, agentId, kind: "agent" },
    type,
    content,
    createdAtMs: Date.now(),
  };
}

function taskMessage(sessionId, agentId, content) {
  return message(sessionId, agentId, content, "task");
}

const worker = (overrides = {}) => ({
  id: "worker",
  instructions: "Do the task.",
  model: { model: "scripted" },
  ...overrides,
});

async function scriptedTask() {
  const model = createScriptedModelAdapter([
    { toolCalls: [{ callId: "t1", name: "delegate_task", arguments: { message: "research" } }] },
    { content: "worker result" },
    { content: "parent final" },
  ]);
  const port = createLocalAgentSessionPort({
    model,
    executionAdapter: createLocalExecutionAdapter(),
    identity,
    agents: { worker: worker() },
    store: new FileAgentSessionStore(storePath),
  });
  const parent = {
    id: "triage",
    instructions: "Delegate bounded work.",
    model: { model: "scripted" },
    tools: [createSessionTaskTool({ port, agentId: "worker", name: "delegate_task" })],
  };
  const result = await createAgentRuntime({ model, defaultIdentity: identity }).run(parent, {
    prompt: "delegate this",
  });
  const sessions = await port.list();
  console.log(`  status=${result.status} output=${JSON.stringify(result.output ?? result.error)}`);
  console.log(`  sessions=${sessions.length} mode=${sessions[0]?.mode ?? "-"}`);
}

async function scriptedSession() {
  const model = createScriptedModelAdapter([
    { content: "first specialist reply" },
    { content: "second specialist reply" },
  ]);
  const port = createLocalAgentSessionPort({
    model,
    executionAdapter: createLocalExecutionAdapter(),
    identity,
    store: new FileAgentSessionStore(storePath),
  });
  const handle = await port.spawn({
    agentId: "worker",
    agent: worker(),
    mode: "session",
    task: taskMessage("demo-parent", "worker", "start"),
    context: { mode: "none" },
  });
  await handle.send(taskMessage("demo-parent", "worker", "first"));
  const first = await handle.wait({ for: "completion", timeoutMs: 5000 });
  await handle.send(taskMessage("demo-parent", "worker", "second"));
  const second = await handle.wait({ for: "completion", timeoutMs: 5000 });
  console.log(`  first=${JSON.stringify(first.output ?? first.status)}`);
  console.log(`  second=${JSON.stringify(second.output ?? second.status)}`);
  await handle.close();
}

async function scriptedHandoff() {
  const triageModel = createScriptedModelAdapter([
    { toolCalls: [{ callId: "h1", name: "transfer_to_billing", arguments: { reason: "refund" } }] },
  ]);
  const triage = {
    id: "triage",
    instructions: "Route the conversation.",
    model: { model: "scripted" },
    handoffs: [
      {
        agentId: "billing",
        description: "Handles invoices and refunds.",
        when: "the user asks about billing or refunds",
        context: { mode: "all" },
      },
    ],
  };
  const runtime = createAgentRuntime({ model: triageModel });
  const outcome = await runtime.run(triage, { prompt: "I need a refund for order 123" });
  if (outcome.status !== "Handoff") {
    console.log(`  unexpected status=${outcome.status}`);
    return;
  }

  const router = new ConversationRouter({
    store: new FileConversationStore(storePath),
  });
  await router.create({
    conversationId: "demo-conversation",
    activeAgentId: "triage",
    parentAgentId: "supervisor",
  });
  const routed = await router.route("demo-conversation", outcome);
  const billingModel = createScriptedModelAdapter([{ content: "billing resolved" }]);
  const target = await createAgentRuntime({ model: billingModel }).run(
    {
      id: routed.activeAgentId,
      instructions: "Handle billing.",
      model: { model: "scripted" },
    },
    outcome.input ?? { prompt: "continue" },
  );
  console.log(`  handoff=${outcome.toAgentId} active=${routed.activeAgentId}`);
  console.log(`  target=${JSON.stringify(target.output ?? target.status)}`);
}

async function scriptedRestore() {
  const first = createLocalAgentSessionPort({
    model: createScriptedModelAdapter([{ content: "child result" }]),
    executionAdapter: createLocalExecutionAdapter(),
    identity,
    store: new FileAgentSessionStore(storePath),
    agents: { parent: worker({ id: "parent" }), worker: worker() },
  });
  const parent = await first.spawn({
    requestId: "demo-parent-session",
    agentId: "parent",
    agent: worker({ id: "parent" }),
    mode: "session",
    task: taskMessage("root", "parent", "parent task"),
    context: { mode: "none" },
  });
  const child = await first.spawn({
    requestId: "demo-child-session",
    agentId: "worker",
    agent: worker(),
    mode: "task",
    task: taskMessage(parent.descriptor.sessionId, "worker", "child task"),
    context: { mode: "none" },
    parentSessionId: parent.descriptor.sessionId,
  });
  await child.wait({ for: "completion", timeoutMs: 5000 });

  const second = createLocalAgentSessionPort({
    model: createScriptedModelAdapter([]),
    executionAdapter: createLocalExecutionAdapter(),
    identity,
    store: new FileAgentSessionStore(storePath),
    agents: { parent: worker({ id: "parent" }), worker: worker() },
  });
  const tree = await second.list({ rootSessionId: "demo-parent-session" });
  const restored = await second.attach("demo-child-session");
  const messages = await restored.poll();
  console.log(`  tree=${tree.map((entry) => entry.sessionId).sort().join(",")}`);
  console.log(`  child=${restored.descriptor.status} messages=${messages.map((entry) => entry.type).join(">")}`);
}

async function liveHandoff() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("Set OPENAI_API_KEY, OPENAI_BASE_URL, and OPENAI_MODEL for --live");
  }
  const model = createOpenAICompatibleFetchAdapter({
    apiKey,
    baseUrl: process.env.OPENAI_BASE_URL ?? "https://openrouter.ai/api/v1",
  });
  const triage = {
    id: "triage",
    instructions:
      "You are a support triage agent. If the user asks about refunds, invoices, payments, or billing, transfer to billing. Otherwise answer briefly.",
    model: { model: process.env.OPENAI_MODEL ?? "openrouter/free" },
    handoffs: [
      {
        agentId: "billing",
        description: "Handles invoices, refunds, and billing issues.",
        when: "the user asks about a refund, invoice, or billing",
        context: { mode: "all" },
      },
    ],
    limits: { maxTurns: 4 },
  };
  const runtime = createAgentRuntime({ model });
  const outcome = await runtime.run(triage, {
    prompt: "I was charged twice for order 123 and need a refund.",
  });
  console.log(`  triage=${outcome.status}${outcome.status === "Handoff" ? ` target=${outcome.toAgentId}` : ""}`);
  if (outcome.status !== "Handoff") {
    if (outcome.status === "Completed") console.log(`  output=${JSON.stringify(outcome.output)}`);
    return;
  }

  const router = new ConversationRouter({
    store: new FileConversationStore(storePath),
  });
  await router.create({ conversationId: "live-conversation", activeAgentId: "triage" });
  const routed = await router.route("live-conversation", outcome);
  const target = await createAgentRuntime({ model }).run(
    {
      id: routed.activeAgentId,
      instructions: "You are the billing specialist. Resolve the user's billing issue.",
      model: { model: process.env.OPENAI_MODEL ?? "openrouter/free" },
      limits: { maxTurns: 4 },
    },
    outcome.input ?? { prompt: "continue" },
  );
  console.log(`  active=${routed.activeAgentId} target=${target.status}`);
  if (target.status === "Completed") console.log(`  output=${JSON.stringify(target.output)}`);
}

try {
  console.log(`multi-agent harness${live ? " (live)" : " (scripted)"}`);
  console.log(`store: ${storePath}`);
  if (live) {
    console.log("\n[live handoff]");
    await liveHandoff();
  } else {
    console.log("\n[task delegation]");
    await scriptedTask();
    console.log("\n[specialist session]");
    await scriptedSession();
    console.log("\n[handoff + routing]");
    await scriptedHandoff();
    console.log("\n[durable tree restore]");
    await scriptedRestore();
  }
} finally {
  if (keep) {
    console.log(`\nkept: ${storePath}`);
  } else {
    await rm(dir, { recursive: true, force: true });
  }
}
