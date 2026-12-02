import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentRuntime, type AgentRuntimeInstance } from "../src/composition/create-runtime";
import { loadRuntimeConfig } from "../src/infrastructure/config";
import { resolveToolsForAgent } from "../src/capabilities/tool-registry";
import { NoopSandboxDriver } from "../src/adapters/executors/noop-driver";

const execFileAsync = promisify(execFile);
const PG18_BIN = "/usr/lib/postgresql/18/bin";
const HAS_LOCAL_PG = existsSync(join(PG18_BIN, "initdb")) && existsSync(join(PG18_BIN, "pg_ctl"));

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

describe.skipIf(!HAS_LOCAL_PG)("Plugins, Providers, Capabilities, Outbox & Reapers", () => {
  let pgDataDir = "";
  let httpToolServer: Server;
  let httpToolBase = "";
  let runtime: AgentRuntimeInstance;
  let app: Awaited<ReturnType<AgentRuntimeInstance["buildHttpApp"]>>;
  const analyticsEvents: string[] = [];
  const apiKey = "rt_plugin_test_key_123456";

  beforeAll(async () => {
    const pgPort = await findFreePort();
    pgDataDir = mkdtempSync(join(tmpdir(), "kasitek-rt-pg2-"));
    await execFileAsync(join(PG18_BIN, "initdb"), ["-D", pgDataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8"]);
    await execFileAsync(join(PG18_BIN, "pg_ctl"), [
      "-D", pgDataDir,
      "-o", `-p ${pgPort} -k ${pgDataDir} -h 127.0.0.1`,
      "-l", join(pgDataDir, "postgres.log"),
      "start",
    ]);
    await execFileAsync(join(PG18_BIN, "createdb"), ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "runtime_plugin_test"]);
    const databaseUrl = `postgres://postgres@127.0.0.1:${pgPort}/runtime_plugin_test`;

    httpToolServer = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, authHeaderPresent: Boolean(req.headers.authorization) }));
    });
    await new Promise<void>((resolve) => httpToolServer.listen(0, "127.0.0.1", resolve));
    httpToolBase = `http://127.0.0.1:${(httpToolServer.address() as { port: number }).port}`;

    runtime = await createAgentRuntime(
      {
        sandboxDriver: new NoopSandboxDriver(),
        analytics: {
          emit: async (ev) => {
            analyticsEvents.push(ev.name);
          },
        },
        capabilityProviders: [
          {
            id: "custom-plugin",
            toolsForAgent: async () => [
              {
                definition: {
                  name: "custom.echo",
                  description: "Echo tool from plugin",
                  parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
                },
                execute: async (args) => ({ ok: true, output: { echoed: args.msg } }),
              },
            ],
          },
        ],
        redactionScopes: [
          {
            id: "tenant-pii",
            resolveBlockedRecipients: async () => ["vip-secret@example.com"],
          },
        ],
        routes: [
          (fastify) => {
            fastify.get("/v1/custom-plugin/ping", async () => ({ plugin: "active" }));
          },
        ],
      },
      {
        config: loadRuntimeConfig({
          DATABASE_URL: databaseUrl,
          RUNTIME_DB_SCHEMA: "plugins_rt",
          RUNTIME_BOOTSTRAP_API_KEY: apiKey,
        }),
        ensureSchema: true,
        startEventBus: true,
      },
    );
    await runtime.startBackground();
    app = await runtime.buildHttpApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await runtime?.shutdown();
    if (httpToolServer) await new Promise<void>((r) => httpToolServer.close(() => r()));
    if (pgDataDir) {
      await execFileAsync(join(PG18_BIN, "pg_ctl"), ["-D", pgDataDir, "-m", "immediate", "stop"]).catch(() => {});
      rmSync(pgDataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("mounts plugin HTTP routes, capability providers, provider vault encryption, HTTP tool bindings & reaper", async () => {
    const ping = await app.inject({ method: "GET", url: "/v1/custom-plugin/ping" });
    expect(ping.statusCode).toBe(200);
    expect(ping.json()).toEqual({ plugin: "active" });

    // Create encrypted model provider connection via API
    const provRes = await app.inject({
      method: "POST",
      url: "/v1/providers",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        providerId: "openai",
        name: "Primary OpenAI",
        endpoint: "https://api.openai.com/v1",
        protocol: "openai_chat_completions",
        apiKey: "sk-vault-encrypted-key-123456",
        setAsDefaultModel: "gpt-4o-mini",
      },
    });
    expect(provRes.statusCode).toBe(201);

    // Register HTTP capability connection & tool binding
    const connRes = await app.inject({
      method: "POST",
      url: "/v1/connections",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        kind: "http",
        name: "CRM Webhook",
        endpoint: httpToolBase,
        authorizationSecret: "Bearer tool-secret-token-888",
      },
    });
    expect(connRes.statusCode).toBe(201);
    const connId = connRes.json().id;

    const bindRes = await app.inject({
      method: "POST",
      url: `/v1/connections/${connId}/bindings`,
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        alias: "crm.get_order",
        method: "GET",
        path: "/orders/{orderId}",
        requiresApproval: true,
      },
    });
    expect(bindRes.statusCode).toBe(201);
    const bindingId = bindRes.json().id;

    // Create agent bound to that HTTP tool
    const agRes = await app.inject({
      method: "POST",
      url: "/v1/agents",
      headers: { authorization: `Bearer ${apiKey}` },
      payload: {
        name: "plugin-agent",
        configuration: {
          instructions: "Use custom.echo and crm.get_order",
          connectedToolBindingIds: [bindingId],
        },
      },
    });
    expect(agRes.statusCode).toBe(201);
    const agBody = agRes.json();

    // Verify tool resolution loads BOTH plugin capability & HTTP binding w/ encrypted auth
    const resolved = await resolveToolsForAgent(
      {
        pool: runtime.pool,
        schema: runtime.schema,
        vault: runtime.vault,
        sandboxDriver: new NoopSandboxDriver(),
        capabilityProviders: [
          {
            id: "custom-plugin",
            toolsForAgent: async () => [
              {
                definition: { name: "custom.echo", description: "echo", parameters: {} },
                execute: async (args) => ({ ok: true, output: args }),
              },
            ],
          },
        ],
      },
      {
        organizationId: agBody.agent.organizationId,
        agentId: agBody.agent.id,
        configuration: agBody.publishedVersion.configuration,
      },
    );

    expect(resolved.tools.has("custom.echo")).toBe(true);
    expect(resolved.tools.has("crm.get_order")).toBe(true);
    expect(resolved.tools.get("crm.get_order")?.requiresApproval).toBe(true);

    const httpExec = await resolved.tools.get("crm.get_order")!.execute(
      { orderId: "ORD-9" },
      { organizationId: agBody.agent.organizationId, taskId: "t1", agentId: agBody.agent.id, operationId: "op1" },
    );
    expect(httpExec.ok).toBe(true);
    expect((httpExec.output as { url: string; authHeaderPresent: boolean }).url).toBe("/orders/ORD-9");
    expect((httpExec.output as { authHeaderPresent: boolean }).authHeaderPresent).toBe(true);

    // Reaper sweeps cleanly with zero errors
    const sweep = await runtime.reaper.sweepOnce();
    expect(sweep.expiredReviews).toBe(0);
  }, 30_000);
});
