import http2 from "node:http2";
import { randomUUID } from "node:crypto";
import { createEndpointHandler } from "@restatedev/restate-sdk";
import type { AgentRuntimePlugins } from "../contracts/plugins";
import { createAgentRuntime } from "./create-runtime";

async function registerWithRetry(registerFn: () => Promise<void>, attempts = 12): Promise<void> {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      await registerFn();
      return;
    } catch (err) {
      if (i === attempts) {
        console.warn("Restate auto-registration failed after retries:", err);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

export async function startWorkerServer(plugins: AgentRuntimePlugins = {}) {
  const runtime = await createAgentRuntime(plugins, {
    role: "worker",
    ensureSchema: false,
    startEventBus: true,
    startDispatcher: false,
    startReaper: false,
  });
  await runtime.startBackground();

  const handler = createEndpointHandler({
    services: [runtime.runWorkflow],
  });
  const server = http2.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(runtime.config.RESTATE_WORKER_PORT, runtime.config.HOST, () => resolve());
  });

  console.log(
    JSON.stringify({
      service: "kasitek-agent-runtime-worker",
      host: runtime.config.HOST,
      port: runtime.config.RESTATE_WORKER_PORT,
      serviceUrl: runtime.config.RESTATE_SERVICE_URL,
      schema: runtime.schema,
    }),
  );

  // Register deployment with Restate admin asynchronously
  void registerWithRetry(() => runtime.restate.registerDeployment(runtime.config.RESTATE_SERVICE_URL));

  const workerId = randomUUID();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (plugins.workerHeartbeat) {
    heartbeatTimer = setInterval(() => {
      void plugins.workerHeartbeat!({ workerId, status: "alive", timestamp: new Date().toISOString() }).catch(() => {});
    }, 15_000);
  }

  const stop = async () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (plugins.workerHeartbeat) {
      await plugins.workerHeartbeat({ workerId, status: "stopping", timestamp: new Date().toISOString() }).catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  return { server, runtime };
}

if (require.main === module) {
  startWorkerServer().catch((err) => {
    console.error("Worker server failed to start:", err);
    process.exit(1);
  });
}
