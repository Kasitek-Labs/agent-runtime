import { Client, StreamableHTTPClientTransport, SSEClientTransport } from "@modelcontextprotocol/client";
import { PlatformError } from "../../contracts/primitives";
import { containsCredentialReflection } from "../../infrastructure/credential-reflection";

export interface McpEndpointConfig {
  endpoint: string;
  headers?: Record<string, string>;
  authorization?: string;
  transport?: "streamable_http" | "legacy_sse" | "auto";
  timeoutMs?: number;
}

export interface DiscoveredMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

async function connectMcp(cfg: McpEndpointConfig): Promise<{ client: Client; close: () => Promise<void> }> {
  const url = new URL(cfg.endpoint);
  const requestHeaders: Record<string, string> = { ...(cfg.headers ?? {}) };
  if (cfg.authorization) requestHeaders.authorization = cfg.authorization;

  const tryStreamable = async () => {
    const client = new Client({ name: "kasitek-agent-runtime", version: "0.1.0" }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: requestHeaders } });
    await client.connect(transport);
    return { client, close: async () => { await client.close().catch(() => {}); } };
  };

  const trySse = async () => {
    const client = new Client({ name: "kasitek-agent-runtime", version: "0.1.0" }, { capabilities: {} });
    const transport = new SSEClientTransport(url, { requestInit: { headers: requestHeaders } });
    await client.connect(transport);
    return { client, close: async () => { await client.close().catch(() => {}); } };
  };

  if (cfg.transport === "legacy_sse") return trySse();
  if (cfg.transport === "streamable_http") return tryStreamable();
  try {
    return await tryStreamable();
  } catch {
    return await trySse();
  }
}

export async function discoverMcpTools(cfg: McpEndpointConfig): Promise<DiscoveredMcpTool[]> {
  const { client, close } = await connectMcp(cfg);
  try {
    const listed = await client.listTools();
    return (listed.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
    }));
  } finally {
    await close();
  }
}

export async function invokeMcpTool(
  cfg: McpEndpointConfig,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; content: unknown[]; structuredContent?: unknown }> {
  const { client, close } = await connectMcp(cfg);
  try {
    const result = await client.callTool({ name: toolName, arguments: args });
    const serialized = JSON.stringify(result);
    const secrets = [cfg.authorization ?? "", ...Object.values(cfg.headers ?? {})].filter(Boolean);
    if (secrets.length && containsCredentialReflection(serialized, secrets)) {
      throw new PlatformError("MCP_CREDENTIAL_REFLECTED", 502, "MCP tool output reflected protected credentials");
    }
    return {
      isError: Boolean(result.isError),
      content: Array.isArray(result.content) ? result.content : [],
      structuredContent: result.structuredContent,
    };
  } finally {
    await close();
  }
}
