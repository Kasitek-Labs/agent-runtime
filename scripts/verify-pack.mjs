import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-runtime-pack-"));

try {
  const packOut = execFileSync("pnpm", ["pack", "--pack-destination", tmpDir], {
    cwd: ROOT,
    encoding: "utf8",
  });
  const tgzName = fs.readdirSync(tmpDir).find((f) => f.endsWith(".tgz"));
  if (!tgzName) {
    throw new Error(`pnpm pack did not produce a .tgz in ${tmpDir}\n${packOut}`);
  }
  const tgzPath = path.join(tmpDir, tgzName);
  const consumerDir = path.join(tmpDir, "consumer");
  fs.mkdirSync(consumerDir);
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify({ name: "pack-consumer", private: true, type: "module" }, null, 2),
  );
  execFileSync("tar", ["-xzf", tgzPath, "-C", consumerDir], { stdio: "inherit" });

  // Move extracted `package/` into node_modules/@kasitek/agent-runtime
  const nmDir = path.join(consumerDir, "node_modules", "@kasitek/agent-runtime");
  fs.mkdirSync(path.dirname(nmDir), { recursive: true });
  fs.renameSync(path.join(consumerDir, "package"), nmDir);

  const checkScript = `
    import * as root from "@kasitek/agent-runtime";
    import * as contracts from "@kasitek/agent-runtime/contracts";
    import { createLocalExecutionAdapter } from "@kasitek/agent-runtime/adapters/local";
    import { createReplayTestAdapter } from "@kasitek/agent-runtime/adapters/replay";
    import { createScriptedModelAdapter } from "@kasitek/agent-runtime/adapters/scripted-model";
    import { createOpenAICompatibleFetchAdapter } from "@kasitek/agent-runtime/adapters/openai-fetch";
    import { createOpenAIResponsesFetchAdapter } from "@kasitek/agent-runtime/adapters/openai-responses-fetch";
    import { createAnthropicFetchAdapter } from "@kasitek/agent-runtime/adapters/anthropic-fetch";
    import { createGoogleGeminiFetchAdapter } from "@kasitek/agent-runtime/adapters/google-fetch";
    import { createMultiProviderModelAdapter } from "@kasitek/agent-runtime/adapters/providers";
    import { createInMemoryMemoryAdapter, createInMemoryKnowledgeAdapter } from "@kasitek/agent-runtime/adapters/memory";
    import { createMcpToolAdapter } from "@kasitek/agent-runtime/adapters/mcp";
    import { FileAgentSessionStore, FileSessionRouteStore } from "@kasitek/agent-runtime/adapters/session-file";

    if (typeof root.createAgentRuntime !== "function") throw new Error("Missing root.createAgentRuntime");
    if (typeof root.createDelegationTool !== "function") throw new Error("Missing root.createDelegationTool");
    if (typeof root.createProviderModelAdapter !== "function") throw new Error("Missing root.createProviderModelAdapter");
    if (typeof contracts.createInitialRunState !== "function") throw new Error("Missing contracts.createInitialRunState");
    if (typeof createOpenAICompatibleFetchAdapter !== "function") throw new Error("Missing openai-fetch adapter");
    if (typeof createOpenAIResponsesFetchAdapter !== "function") throw new Error("Missing openai-responses-fetch adapter");
    if (typeof createAnthropicFetchAdapter !== "function") throw new Error("Missing anthropic-fetch adapter");
    if (typeof createGoogleGeminiFetchAdapter !== "function") throw new Error("Missing google-fetch adapter");
    if (typeof createMultiProviderModelAdapter !== "function") throw new Error("Missing providers router adapter");
    if (typeof createInMemoryMemoryAdapter !== "function") throw new Error("Missing memory adapter");
    if (typeof createInMemoryKnowledgeAdapter !== "function") throw new Error("Missing knowledge adapter");
    if (typeof createMcpToolAdapter !== "function") throw new Error("Missing mcp adapter");
    if (typeof FileAgentSessionStore !== "function") throw new Error("Missing file session store");
    if (typeof FileSessionRouteStore !== "function") throw new Error("Missing file session route store");

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: { partySize: 8 } }] },
      { content: "Platters ready from packed artifact." },
    ]);
    const rt = root.createAgentRuntime({
      model,
      executionAdapter: createLocalExecutionAdapter(),
      defaultIdentity: { principalId: "pack-check", grants: ["menu:read"] },
    });
    const out = await rt.run(
      {
        id: "pack-agent",
        instructions: "Help",
        model: { model: "scripted" },
        tools: [{
          name: "lookup_menu",
          description: "Lookup",
          requiredGrants: ["menu:read"],
          inputSchema: { type: "object", required: ["partySize"], properties: { partySize: { type: "integer" } } },
          execute: async () => ({ available: true }),
        }],
      },
      { prompt: "Platters for 8?" },
    );
    if (out.status !== "Completed" || out.output !== "Platters ready from packed artifact.") {
      throw new Error("Packed runtime execution failed: " + JSON.stringify(out));
    }
    const replay = createReplayTestAdapter();
    if (replay.id !== "replay-test") throw new Error("Replay adapter mismatch");
    console.log("verify-pack: OK (" + "${tgzName}" + ")");
  `;

  execFileSync(process.execPath, ["--input-type=module", "-e", checkScript], {
    cwd: consumerDir,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
