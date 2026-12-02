import { PlatformError } from "../../contracts/primitives";
import { containsCredentialReflection } from "../../infrastructure/credential-reflection";

export interface HttpOperationSpec {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  baseUrl: string;
  path: string;
  headers?: Record<string, string>;
  authorization?: string;
  timeoutMs?: number;
}

export async function invokeHttpToolOperation(
  spec: HttpOperationSpec,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  let finalPath = spec.path;
  const query = new URLSearchParams();
  const bodyPayload: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(args)) {
    const token = `{${k}}`;
    if (finalPath.includes(token)) {
      finalPath = finalPath.replaceAll(token, encodeURIComponent(String(v)));
    } else if (spec.method === "GET" || spec.method === "DELETE") {
      if (v !== undefined && v !== null) query.set(k, String(v));
    } else {
      bodyPayload[k] = v;
    }
  }

  const base = new URL(spec.baseUrl);
  const full = new URL(`${base.pathname.replace(/\/+$/, "")}/${finalPath.replace(/^\/+/, "")}`, base.origin);
  if ([...query.keys()].length) full.search = query.toString();

  const headers: Record<string, string> = { ...(spec.headers ?? {}), accept: "application/json" };
  if (spec.authorization) headers.authorization = spec.authorization;
  const hasBody = spec.method !== "GET" && spec.method !== "DELETE";
  if (hasBody) headers["content-type"] = "application/json";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs ?? 30_000);
  try {
    const res = await fetch(full.href, {
      method: spec.method,
      headers,
      body: hasBody ? JSON.stringify(bodyPayload) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    const secrets = [spec.authorization ?? "", ...Object.values(spec.headers ?? {})].filter(Boolean);
    if (secrets.length && containsCredentialReflection(text, secrets)) {
      throw new PlatformError("HTTP_TOOL_CREDENTIAL_REFLECTED", 502, "External HTTP tool reflected protected credentials");
    }
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // leave as text
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}
