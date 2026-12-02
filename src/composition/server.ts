import type { AgentRuntimePlugins } from "../contracts/plugins";
import { createAgentRuntime } from "./create-runtime";

export async function startApiServer(plugins: AgentRuntimePlugins = {}) {
  const runtime = await createAgentRuntime(plugins, {
    role: "api",
    ensureSchema: true,
    startEventBus: true,
    startDispatcher: true,
    startReaper: true,
  });
  await runtime.startBackground();
  const app = await runtime.buildHttpApp();
  await app.listen({ host: runtime.config.HOST, port: runtime.config.PORT });
  console.log(
    JSON.stringify({
      service: "kasitek-agent-runtime-api",
      host: runtime.config.HOST,
      port: runtime.config.PORT,
      schema: runtime.schema,
    }),
  );

  const stop = async () => {
    await app.close();
    await runtime.shutdown();
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  return { app, runtime };
}

if (require.main === module) {
  startApiServer().catch((err) => {
    console.error("API server failed to start:", err);
    process.exit(1);
  });
}
