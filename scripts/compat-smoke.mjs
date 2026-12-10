/**
 * Published-package compatibility smoke test.
 *
 * Installs the *published* @kasitek packages from npm into a clean temp
 * project (no workspace links), imports their public surfaces, constructs
 * their clients, runs a scripted agent, and invokes the evals CLI bin.
 * Used by the nightly compat-smoke workflow; also runnable manually:
 *   node scripts/compat-smoke.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PACKAGES = [
  "@kasitek/runtime",
  "@kasitek/agents-client",
  "@kasitek/execution-client",
  "@kasitek/evals-cli",
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kasitek-compat-"));
try {
  fs.writeFileSync(
    path.join(tmpDir, "package.json"),
    JSON.stringify({ name: "compat-smoke", private: true, type: "module" }, null, 2),
  );
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...PACKAGES], {
    cwd: tmpDir,
    stdio: "inherit",
  });

  for (const name of PACKAGES) {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "node_modules", ...name.split("/"), "package.json"), "utf8"),
    );
    console.log(`${name}@${pkg.version}`);
  }

  const check = `
    import {
      createAgentRuntime,
      createLocalExecutionAdapter,
      createProviderModelAdapter,
      createScriptedModelAdapter,
    } from "@kasitek/runtime";
    import { AgentServerClient } from "@kasitek/agents-client";
    import { DurableExecutionAdapter, EngineClient } from "@kasitek/execution-client";

    if (typeof AgentServerClient !== "function") throw new Error("agents-client: AgentServerClient missing");
    const agentsClient = new AgentServerClient({ baseUrl: "http://127.0.0.1:9", apiKey: "smoke" });
    if (!agentsClient) throw new Error("agents-client: construction failed");

    if (typeof EngineClient !== "function" || typeof DurableExecutionAdapter !== "function") {
      throw new Error("execution-client: EngineClient/DurableExecutionAdapter missing");
    }
    const engineClient = new EngineClient({ baseUrl: "http://127.0.0.1:9", token: "smoke", tenantId: "smoke" });
    if (!engineClient) throw new Error("execution-client: construction failed");

    const preset = createProviderModelAdapter({ provider: "openai", apiKey: "sk-smoke" });
    if (!preset) throw new Error("runtime: provider preset construction failed");

    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: { partySize: 8 } }] },
        { content: "compat smoke ok" },
      ]),
      executionAdapter: createLocalExecutionAdapter(),
      defaultIdentity: { principalId: "compat-smoke", grants: ["menu:read"] },
    });
    const result = await runtime.run(
      {
        id: "compat-agent",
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
    if (result.status !== "Completed" || result.output !== "compat smoke ok") {
      throw new Error("runtime: scripted run failed: " + JSON.stringify(result));
    }
    console.log("compat-smoke imports+run: OK");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", check], {
    cwd: tmpDir,
    stdio: "inherit",
  });

  const evalsBin = path.join(tmpDir, "node_modules", ".bin", "evals");
  if (!fs.existsSync(evalsBin)) {
    throw new Error("evals-cli bin missing after install");
  }
  const help = execFileSync(evalsBin, ["--help"], { cwd: tmpDir, encoding: "utf8" });
  if (!help || help.length === 0) throw new Error("evals-cli --help produced no output");
  console.log("compat-smoke evals-cli bin: OK");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
